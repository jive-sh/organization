import { expect, test } from "bun:test";
import type { ApiFromModules } from "convex/server";
import { defineTestApp, type ComponentRegistration } from "convex-test";
import { Option, Struct } from "effect";
import { lineIdOf, noSpend, nothingUsed } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { mutation, query } from "@jive-sh/workflow-platform/component/_generated/server.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { workflows as previous } from "../.files/legacy/docs03/generated/workflows";
import manifest from "../package.json";
import schema from "../dist/convex/schema";
import * as installation from "../dist/convex/workflows";

const hourly = "commandDocMaintenanceHourly";
const child = "commandDocMaintenance";
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
const projects = Array.from({ length: 4 }, (_, i) => ({ documentId: "fixture", tabId: "tab-" + i }));

// Reproduce a timer turn already waiting for its four children. Do not run a timer or connect to a document.
const pendingTurn = mutation({
  args: {},
  handler: async (ctx) => {
    const current = Option.getOrThrowWith(
      Option.filter(Option.fromNullOr(await ctx.db.query("workflows").withIndex("by_creation_time").unique()), ({ name }) => name === hourly),
      () => new Error("Missing hourly workflow"),
    );
    const enteredAt = Date.now();
    const startedBy = "timer.1.hour";
    const task = await ctx.db.insert("tasks", { workflow: hourly, fields: { projects }, files: [] });
    const flow = await ctx.db.insert("flows", { workflow: hourly, task, startedBy, place: "step:" + child, enteredAt });
    const line = lineIdOf({ from: { event: startedBy }, to: { step: child } });
    await ctx.db.insert("stepRuns", {
      workflow: hourly,
      task,
      flow,
      step: child,
      budget: "none",
      status: "running",
      startedAt: enteredAt,
      takenFrom: { place: "line:" + line, enteredAt },
      version: current.version,
      call: 1,
      spend: noSpend,
      used: nothingUsed,
      files: [],
      transcripts: [],
    });
    for (const entryIndex of projects.keys()) {
      await ctx.db.insert("subWorkflowTasks", { workflow: child, flow, entryIndex });
    }
    // Simulate pre-5.6.0 state before placeCounts existed so registerOne backfills atomically.
    const maybeState = Option.fromNullOr(
      await ctx.db
        .query("placeCountState")
        .withIndex("by_workflow", (q) => q.eq("workflow", hourly))
        .unique(),
    );
    if (Option.isSome(maybeState)) await ctx.db.delete(maybeState.value._id);
    return { workflow: hourly, task, flow, step: child };
  },
});

const pendingState = query({
  args: {},
  handler: async (ctx) => ({
    tasks: await ctx.db.query("tasks").withIndex("by_creation_time").take(256),
    flows: await ctx.db.query("flows").withIndex("by_creation_time").take(256),
    runs: await ctx.db.query("stepRuns").withIndex("by_creation_time").take(256),
    children: await ctx.db.query("subWorkflowTasks").withIndex("by_creation_time").take(256),
  }),
});

const fixture = { pendingTurn, pendingState };
type Platform = ComponentApi & ApiFromModules<{ fixture: typeof fixture }>;
const register: ComponentRegistration<Platform> = (t, name) =>
  t.registerComponent(name, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/fixture.ts": async () => fixture,
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
  });

test("Contents 0.6 preserves a 0.3 hourly run, its four child identities and their queue order", async () => {
  const app = defineTestApp({ schema, components: { [child]: { register }, [hourly]: { register } } });
  const { internal, createTest } = app.defineModules({ workflows: installation });
  const t = createTest({ transactionLimits: true });
  const parent = app.components[hourly];
  const tabs = app.components[child];
  for (const definition of previous) {
    const component = definition.name === child ? tabs : parent;
    await t.mutation(component.workflows.register, {
      graph: definition.graph,
      package: Option.getOrThrow(definition.package),
      hooks,
    });
  }
  const turn = await t.mutation(parent.fixture.pendingTurn, {});
  for (const [entryIndex, fields] of projects.entries()) {
    const task = await t.mutation(tabs.tasks.create, { workflow: child, parent: { ...turn, entryIndex }, fields });
    await t.mutation(parent.tasks.recordSubWorkflowTask, { flow: turn.flow, entryIndex, task });
  }
  const snapshot = async () => ({
    turn: await t.query(parent.fixture.pendingState, {}),
    tabs: await t.query(tabs.fixture.pendingState, {}),
  });
  const before = await snapshot();
  expect(before.turn.children.map(Struct.pick(["task"]))).toEqual(before.tabs.tasks.map((row) => ({ task: row._id })));
  expect(before.tabs.flows).toHaveLength(4);
  expect(before.turn.runs).toMatchObject([{ status: "running" }]);
  for (const workflow of [child, hourly] as const) {
    await t.mutation(internal.workflows.registerOne, { workflow, hooks });
    const component = app.components[workflow];
    const registered = Option.getOrThrow(Option.fromNullOr(await t.query(component.workflows.get, { workflow })));
    expect(registered).toMatchObject({ package: { version: manifest.dependencies["jive-agentic-workflow-command-doc-maintenance"] } });
    expect(await snapshot()).toEqual(before);
  }
  const waiting = await t.query(tabs.workflows.counts, { workflow: child });
  const contents = lineIdOf({ from: { event: "task" }, to: { step: "contents" } });
  expect(waiting.lines.filter((row) => row.line === contents)).toEqual([{ line: contents, tasks: 4 }]);
  expect((await t.query(parent.workflows.counts, { workflow: hourly })).steps).toEqual([{ step: child, tasks: 1 }]);
});
