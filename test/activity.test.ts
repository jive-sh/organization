import * as sessionSync from "../dist/convex/sessionSync";
import { session } from "./sessions";
import { expect, setSystemTime, test } from "bun:test";
import { defineTestApp, type ComponentRegistration } from "convex-test";
import type { ApiFromModules } from "convex/server";
import { v } from "convex/values";
import { Option, Schema } from "effect";
import { activityOfGraph, lineIdOf, noSpend, nothingUsed } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { mutation } from "@jive-sh/workflow-platform/component/_generated/server.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as steps from "@jive-sh/workflow-platform/component/steps.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { skillRefinement as previous } from "../.files/legacy/v07/generated/workflows";
import { organization } from "../dist/convex/organization";
import schema from "../dist/convex/schema";
import * as installation from "../dist/convex/workflows";
import * as workflowView from "../dist/convex/workflowView";
import { at, NOTHING } from "./answers";

const workflow = skillRefinement.name;
const hour = 3_600_000;
const timer = lineIdOf({ from: { event: "timer.5.minute" }, to: { step: "requeueDue" } });
const feedback = lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } });
const usable = lineIdOf({ from: { step: "calibrate", endState: "usable" }, to: { step: "classify" } });

// Native records from before tasks.createdAt and flows.admittedAt. Insert history only
// in the test component, so no worker, timer or external service has to run.
const history = mutation({
  args: { count: v.number(), isTimer: v.boolean() },
  handler: async (ctx, { count, isTimer }) => {
    const now = Date.now();
    const endedAs = isTimer ? "checked" : "failed";
    // Feedback passes calibration before the 24-hour window but finishes inside it.
    const endedAt = now + (isTimer ? 4000 : 24 * hour);
    for (let i = 0; i < count; i++) {
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [], endedAs });
      const flow = await ctx.db.insert("flows", {
        workflow,
        task,
        startedBy: isTimer ? "timer.5.minute" : "task",
        place: "end:" + endedAs,
        enteredAt: endedAt,
      });
      const run = {
        workflow,
        task,
        flow,
        status: "ended" as const,
        call: 1,
        version: "legacy",
        spend: noSpend,
        used: nothingUsed,
        files: [],
        transcripts: [],
      };
      if (!isTimer) {
        await ctx.db.insert("stepRuns", {
          ...run,
          step: "calibrate",
          budget: "agents",
          endState: "usable",
          takenFrom: { place: "line:" + feedback, enteredAt: now },
          startedAt: now + (i % 2 ? 500 : 1500),
          endedAt: now + 2000,
        });
      }
      await ctx.db.insert("stepRuns", {
        ...run,
        step: isTimer ? "requeueDue" : "classify",
        budget: "cpu",
        endState: endedAs,
        takenFrom: { place: "line:" + (isTimer ? timer : usable), enteredAt: isTimer ? now : now + 2000 },
        startedAt: endedAt - 1000,
        endedAt,
      });
    }
    // Simulate pre-5.6.0 state before placeCounts existed so registerOne backfills atomically.
    const maybeState = Option.fromNullOr(
      await ctx.db
        .query("placeCountState")
        .withIndex("by_workflow", (q) => q.eq("workflow", workflow))
        .unique(),
    );
    if (Option.isSome(maybeState)) await ctx.db.delete(maybeState.value._id);
  },
});

const Counts = Schema.Struct({
  lines: Schema.Array(Schema.Struct({ line: Schema.String, tasks: Schema.Number })),
  steps: Schema.Array(Schema.Struct({ step: Schema.String, tasks: Schema.Number })),
  ends: Schema.Array(Schema.Struct({ end: Schema.String, tasks: Schema.Number })),
});

type Platform = ComponentApi & ApiFromModules<{ fixture: { history: typeof history } }>;
const register: ComponentRegistration<Platform> = (t, name) =>
  t.registerComponent(name, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/fixture.ts": async () => ({ history }),
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
    "./platform/steps.ts": async () => steps,
  });

test("members see numeric Skill refinement activity with 3,162 legacy step runs and four waiting tasks", async () => {
  const app = defineTestApp({ schema, components: { skillRefinement: { register } } });
  const component = app.components.skillRefinement;
  const { api, internal, createTest } = app.defineModules({
    sessionSync,
    workflows: installation,
    workflowView,
  });

  const t = createTest({ transactionLimits: true });
  const asOf = Date.now();
  try {
    setSystemTime(asOf - 48 * hour);
    await t.mutation(component.workflows.register, { graph: previous.graph, package: Option.getOrThrow(previous.package) });
    // 1,230 single-step timer turns and 966 two-step feedback tasks.
    for (const batch of [
      { isTimer: true, total: 1230, age: 48 },
      { isTimer: false, total: 966, age: 26 },
    ]) {
      setSystemTime(asOf - batch.age * hour);
      for (let remaining = batch.total; remaining > 0; remaining -= 250) {
        await t.mutation(component.fixture.history, { count: Math.min(remaining, 250), isTimer: batch.isTimer });
      }
    }
    setSystemTime(asOf - 60_000);
    await t.run(async (ctx) => {
      await ctx.db.insert("organizationTeamMemberships", {
        organization,
        account: "member",
        team: "engineering",
        addedBy: "owner",
        addedAt: Date.now(),
      });
    });
    const member = await session(t, { account: "member" });
    const pending: string[] = [];
    for (let i = 0; i < 4; i++) {
      pending.push(await t.mutation(component.tasks.create, { workflow, fields: { item: String(i) } }));
    }
    await t.mutation(internal.workflows.registerOne, {
      workflow,
      hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    });
    const counts = Schema.decodeUnknownSync(Counts)(await t.query(api.workflowView.counts, { ...member, workflow }));
    const runtime: unknown = await t.query(api.workflowView.activityRuntime, {
      ...member,
      workflow,
      asOf,
    });
    expect(at(runtime, "workflow", "queued")).toHaveLength(4);
    expect(at(runtime, "edges", feedback, "queued")).toEqual(pending.map((id) => expect.objectContaining({ id })));
    expect(at(runtime, "workflow", "running")).toEqual([]);
    const graph = activityOfGraph(skillRefinement.graph);
    const stats = await Promise.all(
      graph.steps.map(({ id }) =>
        t.query(api.workflowView.stepStats, {
          ...member,
          workflow,
          step: id,
          since: asOf - 168 * hour,
          until: asOf,
        }),
      ),
    );
    expect(stats.reduce((sum, step) => sum + step.calls, 0)).toBe(3162);
    for (const { line, tasks } of counts.lines) expect(at(runtime, "edges", line, "queued")).toHaveLength(tasks);
    for (const { step, tasks } of counts.steps) {
      expect(at(runtime, "steps", step, "running")).toHaveLength(tasks);
      expect(at(runtime, "steps", step, "queued")).toHaveLength(step === "calibrate" ? 4 : 0);
    }
    for (const { end, tasks } of counts.ends) expect(at(runtime, "ends", end, "windows", 168, "completed")).toBe(tasks);
    for (const { hours, turns, admitted, items } of [
      { hours: 1, turns: 0, admitted: 0, items: 0 },
      { hours: 24, turns: 0, admitted: 0, items: 966 },
      { hours: 168, turns: 1230, admitted: 966, items: 966 },
    ] as const) {
      expect(at(runtime, "workflow", "windows", hours)).toMatchObject({ count: turns + admitted + 4, completed: turns + items });
      expect(at(runtime, "edges", timer, "windows", hours)).toMatchObject({ completed: turns, finishedThrough: turns });
      expect(at(runtime, "ends", "checked", "windows", hours, "completed")).toBe(turns);
      expect(at(runtime, "ends", "failed", "windows", hours, "completed")).toBe(items);
      expect(at(runtime, "edges", feedback, "windows", hours)).toMatchObject({ count: admitted + 4, finishedThrough: items });
      expect(at(runtime, "edges", usable, "windows", hours)).toMatchObject({ count: admitted, finishedThrough: items });
      expect(at(runtime, "steps", "calibrate", "windows", hours, "time")).toEqual(
        items ? { total: items * 1000, average: 1000, p50: 500, p90: 1500, p99: 1500 } : NOTHING,
      );
      expect(at(runtime, "edges", feedback, "windows", hours, "wait")).toEqual(
        items ? { total: items * 1000, average: 1000, p50: 500, p90: 1500, p99: 1500 } : NOTHING,
      );
      expect(at(runtime, "steps", "requeueDue", "windows", hours, "time")).toEqual(turns ? expect.objectContaining({ average: 1000 }) : NOTHING);
      const expected = new Map(
        Object.entries({
          requeueDue: { completed: turns, finishedThrough: turns },
          calibrate: { completed: admitted, finishedThrough: items },
          classify: { completed: items, finishedThrough: items },
        }),
      );
      for (const { id } of graph.steps) {
        expect(at(runtime, "steps", id, "windows", hours)).toMatchObject(
          Option.getOrElse(Option.fromUndefinedOr(expected.get(id)), () => ({ completed: 0, finishedThrough: 0 })),
        );
      }
    }
    expect(at(runtime, "steps", "requeueDue", "windows", 168, "time", "total")).toBe(1230 * 1000);
    expect(at(runtime, "steps", "calibrate", "windows", 24, "time", "total")).toBe(966 * 1000);
    expect(at(runtime, "edges", feedback, "windows", 24, "wait", "total")).toBe(966 * 1000);
  } finally {
    setSystemTime();
  }
}, 30_000);
