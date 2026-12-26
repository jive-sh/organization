import { expect, test } from "bun:test"
import { componentsGeneric, makeFunctionReference, queryGeneric, type FunctionReference } from "convex/server"
import { convexTest } from "convex-test"
import { Option } from "effect"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts"
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts"
import * as worker from "@jive-sh/workflow-platform/component/worker.ts"
import * as steps from "@jive-sh/workflow-platform/component/steps.ts"
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"
import { activityOfGraph } from "@jive-sh/workflow-platform"
import { workflows as installed } from "../src/convex/installedWorkflows"
import * as installation from "../src/convex/workflows"
import * as workflowView from "../src/convex/workflowView"
import { organization } from "../src/convex/organization"
import schema from "../src/convex/schema"
import { workerModelResources, workflowNames } from "../src/convex/installed"
import manifest from "../package.json"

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
  expect(installed.filter(definition => "review" in definition).map(definition => definition.name)).toEqual([workflow])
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
    steps: definitions.map(({ activity, ...step }) => activity?.kind === "decision" ? { ...step, activity } : step),
    lines: lines.map(({ guard, ...line }) => line),
  }
  const legacy = () => t.mutation(component.workflows.register, { graph, package: Option.getOrThrow(skillRefinement.package) })
  const enable = () => t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
    workflow, hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
  })
  const create = (item: string) => t.mutation(component.tasks.create, { workflow, fields: { item } })
  const read = (task: string) => t.query(component.tasks.get, { task })
  const take = async (step: string, task: string) => {
    const group = definitions.find(one => one.id === step)?.modelGroup
    const choice = group && skillRefinement.graph.modelGroups?.[group]?.choices[0]
    const result = await t.mutation(component.worker.take, {
      worker: "reviewer", leaseMs: 60_000,
      steps: [{ workflow, step, ...(choice && { modelChoice: { ...choice, connector: "Fixture" } }) }],
    })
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

test("all six installed definitions retain their identities, labeled queues and member-only measurements", async () => {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  })
  const packages = {
    computeCheck: "jive-agentic-workflow-compute-check",
    computeMountCheck: "jive-agentic-workflow-compute-check",
    commentAnswering: "jive-agentic-workflow-comment-answering",
    skillRefinement: "jive-agentic-workflow-skill-refinement",
    commandDocMaintenance: "jive-agentic-workflow-command-doc-maintenance",
    commandDocMaintenanceHourly: "jive-agentic-workflow-command-doc-maintenance",
  } as const
  expect([...workflowNames].sort()).toEqual(Object.keys(packages).sort())
  expect(installed.map(one => one.name).sort()).toEqual(Object.keys(packages).sort())
  for (const name of workflowNames) {
    t.registerComponent(name, platformSchema, {
      "./platform/_generated/api.ts": async () => ({}),
      "./platform/workflows.ts": async () => workflows,
      "./platform/tasks.ts": async () => tasks,
      "./platform/steps.ts": async () => steps,
      "./platform/worker.ts": async () => worker,
    })
  }
  const member = t.withIdentity({ issuer: "https://api.jive.sh", subject: "member", organization, role: "member" })
  const graph = makeFunctionReference<"query">("workflowView:workflow")
  const activity = makeFunctionReference<"query">("workflowView:activityRuntime")
  const asOf = Date.now()
  for (const definition of installed) {
    const workflow = definition.name
    const name = packages[workflow as keyof typeof packages]
    const version = workflow === "commentAnswering" ? "0.4.0" : manifest.dependencies[name]
    await t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
      workflow, hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    })
    await expect(t.query(graph, { workflow })).rejects.toThrow("WorkflowAccessRefused")
    await expect(t.query(activity, { workflow, asOf })).rejects.toThrow("WorkflowAccessRefused")
    const registered = await member.query(graph, { workflow })
    expect(registered.graph).toEqual(definition.graph)
    expect(registered.package).toMatchObject({ name, version })
    const diagram = activityOfGraph(definition.graph)
    expect(diagram.edges.every(edge => edge.guard?.trim())).toBe(true)
    for (const step of diagram.steps) {
      expect(diagram.edges.some(edge => edge.from === step.id)).toBe(true)
    }
    const runtime = await member.query(activity, { workflow, asOf })
    expect(runtime.asOf).toBe(asOf)
    for (const hours of [1, 24, 168]) {
      expect(runtime.workflow.windows[hours].completed).toBe(0)
      for (const end of definition.graph.endStates) expect(runtime.ends[end].windows[hours].completed).toBe(0)
    }
    if (workflow !== "skillRefinement") continue
    const groups = definition.graph.modelGroups!
    expect(Object.keys(definition.graph.resources ?? {}).sort()).toEqual([...workerModelResources.skillRefinement].sort())
    for (const [id, group] of Object.entries(groups)) {
      expect(runtime.modelGroups[id].active).toBeNull()
      expect(runtime.modelGroups[id].choices).toEqual(group.choices.map(({ model }) =>
        expect.objectContaining({ name: model, windows: null })))
    }
    for (const step of definition.graph.steps) {
      const kind = step.kind === "agent" ? "agent" : step.activity?.kind
      if (kind === "agent" || kind === "decision") expect(groups[step.modelGroup!].kind).toBe(kind)
    }
  }
})
