import { expect, test } from "bun:test"
import { componentsGeneric, makeFunctionReference, queryGeneric, type FunctionReference } from "convex/server"
import { convexTest } from "convex-test"
import { Option } from "effect"
import type { ComponentApi } from "workflow-component/component/_generated/component.js"
import platformSchema from "workflow-component/component/schema.ts"
import * as tasks from "workflow-component/component/tasks.ts"
import * as worker from "workflow-component/component/worker.ts"
import * as steps from "workflow-component/component/steps.ts"
import * as workflows from "workflow-component/component/workflows.ts"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"
import { activityOfGraph } from "@jive-sh/workflow-platform"
import { workflows as installed } from "../src/convex/installedWorkflows"
import * as installation from "../src/convex/workflows"
import * as workflowView from "../src/convex/workflowView"
import { organization } from "../src/convex/organization"
import schema from "../src/convex/schema"

test("comment answering registers the original worker and diagram without a style classifier", async () => {
  const workflow = "commentAnswering"
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  })
  t.registerComponent(workflow, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
  })
  await t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
    workflow, hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
  })
  const member = t.withIdentity({ issuer: "https://api.jive.sh", subject: "member", organization, role: "member" })
  const registered = await member.query(makeFunctionReference<"query">("workflowView:workflow"), { workflow })
  expect(registered.package).toEqual({
    name: "jive-agentic-workflow-comment-answering", version: "0.4.0",
    repository: "https://github.com/jive-sh/jive-agentic-workflow-comment-answering",
  })
  const activity = activityOfGraph(registered.graph)
  expect(activity.steps).toHaveLength(9)
  expect(activity.steps.every(step => step.description)).toBe(true)
  expect(activity.steps.find(step => step.id === "decide")?.question).toBe("What needs a response?")
  expect(activity.steps.some(step => step.id === "checkStyle")).toBe(false)
  expect(registered.graph.resources).toBeUndefined()
  const component = componentsGeneric()[workflow] as unknown as ComponentApi
  const fields = { source: "workflow-diagram", event: "comment", comment: "first" }
  const id = await t.mutation(component.tasks.create, { workflow, fields })
  const run = await t.mutation(component.worker.take, {
    worker: "original", steps: [{ workflow, step: "decide" }], leaseMs: 60_000,
  })
  expect(run?.task).toMatchObject({ id, fields })
})

test("only skill refinement uses review and a same-version registration preserves a running judge", async () => {
  const workflow = skillRefinement.name
  expect(installed.filter(definition => definition.review).map(definition => definition.name)).toEqual([workflow])
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  })
  t.registerComponent(workflow, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
    "./platform/steps.ts": async () => steps,
    "./platform/proof.ts": async () => ({
      decisions: queryGeneric({ args: {}, handler: async ctx =>
        (await ctx.db.query("reviews").collect()).map(row => row.state.kind) }),
    }),
  })
  const component = componentsGeneric()[workflow] as unknown as ComponentApi & {
    proof: { decisions: FunctionReference<"query", "internal", {}, string[]> }
  }
  // Changing only activity metadata and review settings needs no change of worker.
  const { title, events, steps: definitions, lines, ...base } = skillRefinement.graph
  const graph = {
    ...base,
    events: events.map(event => event.kind === "task" || event.kind === "request"
      ? { id: event.id, kind: event.kind }
      : event),
    steps: definitions.map(({ activity, ...step }) => step),
    lines: lines.map(({ guard, ...line }) => line),
  }
  const legacy = () => t.mutation(component.workflows.register, { graph, package: Option.getOrThrow(skillRefinement.package) })
  const enable = () => t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
    workflow, hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
  })
  const create = (item: string) => t.mutation(component.tasks.create, { workflow, fields: { item } })
  const read = (task: string) => t.query(component.tasks.get, { task })
  const take = async (step: string, task: string) => {
    const result = await t.mutation(component.worker.take, { worker: "reviewer", steps: [{ workflow, step }], leaseMs: 60_000 })
    expect(result?.task.id).toBe(task)
    return result!.run
  }
  const finish = (run: Awaited<ReturnType<typeof take>>, endState: string) =>
    t.mutation(component.worker.complete, { workflow, run, endState })
  const draft = async (task: string) => {
    await finish(await take("draft", task), "drafted")
    await finish(await take("choose", task), "chosen")
    await finish(await take("retire", task), "retired")
    await finish(await take("ab", task), "written")
    return take("judge", task)
  }
  const start = async (task: string) => {
    await finish(await take("calibrate", task), "usable")
    await finish(await take("classify", task), "classified")
    return draft(task)
  }
  await legacy()
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } })
  const first = await create("first")
  const judge = await start(first)
  const second = await create("queued")
  const before = await Promise.all([read(first), read(second)])
  await enable()
  expect(await Promise.all([read(first), read(second)])).toEqual(before)
  const member = t.withIdentity({ issuer: "https://api.jive.sh", subject: "member", organization, role: "member" })
  const registered = makeFunctionReference<"query">("workflowView:workflow")
  expect(title).toBe("Skill refinement")
  const current = await member.query(registered, { workflow })
  expect(current.graph).toEqual(skillRefinement.graph)
  expect(current.package).toEqual(Option.getOrThrow(skillRefinement.package))
  const activity = makeFunctionReference<"query">("workflowView:activityRuntime")
  const args = { workflow, asOf: Date.now() }
  await expect(t.query(activity, args)).rejects.toThrow("WorkflowAccessRefused")
  const live = await member.query(activity, args)
  expect(live).toMatchObject({
    workflow: { running: [{ id: first }], queued: [{ id: second }], windows: { 168: { completed: 0 } } },
    steps: {
      judge: { running: [{ id: first }], windows: { 168: { finishedThrough: 0 } } },
      calibrate: { queued: [{ id: second }], windows: { 168: { completed: 1, finishedThrough: 0 } } },
    },
  })
  await finish(judge, "draftAgain")
  await finish(await draft(first), "winner")
  await finish(await take("install", first), "installed")
  expect((await read(first))?.endedAs).toBe("installed")
  expect(await member.query(activity, { workflow, asOf: Date.now() })).toMatchObject({
    workflow: { running: [], queued: [{ id: second }], windows: { 168: { completed: 1 } } },
    steps: { judge: { windows: { 168: { completed: 1, finishedThrough: 1 } } } },
    ends: { installed: { windows: { 168: { completed: 1 } } } },
  })
  await finish(await start(second), "noWinner")
  expect((await read(second))?.endedAs).toBe("noWinner")
  const third = await create("failure")
  await finish(await start(third), "failed")
  expect((await read(third))?.endedAs).toBe("failed")
  const last = await create("rollback")
  const pending = await start(last)
  const retained = await Promise.all([read(first), read(second), read(last)])
  await legacy()
  expect((await member.query(registered, { workflow })).graph).toEqual(graph)
  expect(await Promise.all([read(first), read(second), read(last)])).toEqual(retained)
  await finish(pending, "noWinner")
  expect((await read(last))?.endedAs).toBe("noWinner")
  expect(await t.query(component.proof.decisions, {})).toEqual(["revision", "approval", "rejection", "failure"])
  expect((await t.query(component.workflows.counts, { workflow })).budgets).toEqual({
    agents: { inUse: 0, limit: 1 }, cpu: { inUse: 0, limit: 1 },
  })
})
