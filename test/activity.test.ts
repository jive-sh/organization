import { expect, setSystemTime, test } from "bun:test"
import { defineTestApp, type ComponentRegistration } from "convex-test"
import type { ApiFromModules } from "convex/server"
import { v } from "convex/values"
import { Option } from "effect"
import { activityOfGraph, lineIdOf, noSpend, nothingUsed } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { mutation } from "@jive-sh/workflow-platform/component/_generated/server.js"
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts"
import * as steps from "@jive-sh/workflow-platform/component/steps.ts"
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts"
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"
import { skillRefinement as previous } from "previous-skill-refinement/workflows"
import { organization } from "../src/convex/organization"
import schema from "../src/convex/schema"
import * as installation from "../src/convex/workflows"
import * as workflowView from "../src/convex/workflowView"

const workflow = skillRefinement.name
const timer = lineIdOf({ from: { event: "timer.5.minute" }, to: { step: "requeueDue" } })
const feedback = lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } })
const usable = lineIdOf({ from: { step: "calibrate", endState: "usable" }, to: { step: "classify" } })

// Native records from before tasks.createdAt and flows.admittedAt. Insert history only
// in the test component, so no worker, timer or external service has to run.
const history = mutation({
  args: { count: v.number(), isTimer: v.boolean() },
  handler: async (ctx, { count, isTimer }) => {
    const now = Date.now()
    const endedAs = isTimer ? "checked" : "failed"
    for (let i = 0; i < count; i++) {
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [], endedAs })
      const flow = await ctx.db.insert("flows", {
        workflow, task, startedBy: isTimer ? "timer.5.minute" : "task",
        place: "end:" + endedAs, enteredAt: now + 4000,
      })
      const run = {
        workflow, task, flow, status: "ended" as const, call: 1, version: "legacy",
        spend: noSpend, used: nothingUsed, files: [], transcripts: [],
      }
      if (!isTimer) {
        await ctx.db.insert("stepRuns", {
          ...run, step: "calibrate", budget: "agents", endState: "usable",
          takenFrom: { place: "line:" + feedback, enteredAt: now },
          startedAt: now + 1000, endedAt: now + 2000,
        })
      }
      await ctx.db.insert("stepRuns", {
        ...run, step: isTimer ? "requeueDue" : "classify", budget: "cpu", endState: endedAs,
        takenFrom: { place: "line:" + (isTimer ? timer : usable), enteredAt: isTimer ? now : now + 2000 },
        startedAt: now + 3000, endedAt: now + 4000,
      })
    }
  },
})

type Platform = ComponentApi & ApiFromModules<{ fixture: { history: typeof history } }>
const register: ComponentRegistration<Platform> = (t, name) => t.registerComponent(name, platformSchema, {
  "./platform/_generated/api.ts": async () => ({}),
  "./platform/fixture.ts": async () => ({ history }),
  "./platform/workflows.ts": async () => workflows,
  "./platform/tasks.ts": async () => tasks,
  "./platform/steps.ts": async () => steps,
})

test("members see numeric Skill refinement activity with 3,162 legacy step runs and four waiting tasks", async () => {
  const app = defineTestApp({ schema, components: { skillRefinement: { register } } })
  const component = app.components.skillRefinement
  const { api, internal, createTest } = app.defineModules({ workflows: installation, workflowView })
  const t = createTest({ transactionLimits: true })
  const member = t.withIdentity({ issuer: "https://api.jive.sh", subject: "member", organization, role: "member" })
  const asOf = Date.now()
  const hour = 3_600_000
  try {
    setSystemTime(asOf - 48 * hour)
    await t.mutation(component.workflows.register, { graph: previous.graph, package: Option.getOrThrow(previous.package) })
    // 1,230 single-step timer turns and 966 two-step feedback tasks.
    for (const batch of [{ isTimer: true, total: 1230, age: 48 }, { isTimer: false, total: 966, age: 2 }]) {
      setSystemTime(asOf - batch.age * hour)
      for (let remaining = batch.total; remaining > 0; remaining -= 250) {
        await t.mutation(component.fixture.history, { count: Math.min(remaining, 250), isTimer: batch.isTimer })
      }
    }
    setSystemTime(asOf - 60_000)
    for (let i = 0; i < 4; i++) await t.mutation(component.tasks.create, { workflow, fields: { item: String(i) } })
    await t.mutation(internal.workflows.registerOne, {
      workflow, hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    })
    const counts = await member.query(api.workflowView.counts, { workflow })
    const runtime = await member.query(api.workflowView.activityRuntime, { workflow, asOf })
    expect(runtime.workflow.queued).toHaveLength(4)
    expect(runtime.workflow.running).toEqual([])
    const graph = activityOfGraph(skillRefinement.graph)
    const stats = await Promise.all(graph.steps.map(({ id }) => member.query(api.workflowView.stepStats, {
      workflow, step: id, since: asOf - 168 * hour, until: asOf,
    })))
    expect(stats.reduce((sum, step) => sum + step.calls, 0)).toBe(3162)
    for (const { line, tasks } of counts.lines) expect(runtime.edges[line].queued).toHaveLength(tasks)
    for (const { step, tasks } of counts.steps) {
      expect(runtime.steps[step].running).toHaveLength(tasks)
      expect(runtime.steps[step].queued).toHaveLength(step === "calibrate" ? 4 : 0)
    }
    for (const { end, tasks } of counts.ends) expect(runtime.ends?.[end].windows[168].completed).toBe(tasks)
    for (const { hours, turns, items } of [
      { hours: 1, turns: 0, items: 0 },
      { hours: 24, turns: 0, items: 966 },
      { hours: 168, turns: 1230, items: 966 },
    ] as const) {
      expect(runtime.workflow.windows[hours]).toMatchObject({ count: turns + items + 4, completed: turns + items })
      expect(runtime.edges[timer].windows[hours].completed).toBe(turns)
      expect(runtime.ends?.checked.windows[hours].completed).toBe(turns)
      expect(runtime.edges[feedback].windows[hours].count).toBe(items + 4)
      const finished = new Map(Object.entries({ requeueDue: turns, calibrate: items, classify: items }))
      for (const { id } of graph.steps) {
        expect(runtime.steps[id].windows[hours].completed).toBe(finished.get(id) ?? 0)
      }
    }
    expect(runtime.steps.requeueDue.windows[168].time?.total).toBe(1230 * 1000)
  } finally {
    setSystemTime()
  }
}, 30_000)
