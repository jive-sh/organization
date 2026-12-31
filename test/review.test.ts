import { session, sessionModules } from "./sessions";
import { expect, test } from "bun:test";
import {
  componentsGeneric,
  makeFunctionReference,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type QueryBuilder,
} from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Predicate, Record, Struct } from "effect";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as worker from "@jive-sh/workflow-platform/component/worker.ts";
import * as steps from "@jive-sh/workflow-platform/component/steps.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { activityOfGraph, type WorkflowGraph } from "@jive-sh/workflow-platform";
import { workflows as installed } from "../dist/convex/installedWorkflows";
import * as installation from "../dist/convex/workflows";
import { platformOf } from "../dist/convex/platform";
import * as workflowView from "../dist/convex/workflowView";
import { organization } from "../dist/convex/organization";
import schema from "../dist/convex/schema";
import { workerModelResources, workflowNames } from "../dist/convex/installed";
import manifest from "../package.json";
import { at, NOTHING } from "./answers";

const platformQuery: QueryBuilder<DataModelFromSchemaDefinition<typeof platformSchema>, "public"> = queryGeneric;
/** The functions this file adds to a platform component, to look into its tables. */
interface Proof {
  proof: { decisions: FunctionReference<"query", "internal", Record<string, never>, string[]> };
}
const isProof = (component: unknown): component is Proof => Predicate.isNotNullish(component);
/** What kind of thing a step's activity is, for a step that says so. */
const maybeActivityOf = (step: unknown) =>
  Option.flatMap(Option.liftPredicate(Predicate.hasProperty("activity"))(step), ({ activity }) =>
    Option.map(Option.liftPredicate(Predicate.hasProperty("kind"))(activity), ({ kind }) => kind),
  );
const isGraph = (graph: unknown): graph is WorkflowGraph => Predicate.hasProperty(graph, "steps");

test("comment answering registers the original worker and diagram without a style classifier", async () => {
  const workflow = "commentAnswering";
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  });
  t.registerComponent(workflow, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
  });
  await t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
    workflow,
    hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
  });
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
  const registered: unknown = await t.query(makeFunctionReference<"query">("workflowView:workflow"), { ...member, workflow });
  expect(at(registered, "package")).toEqual({
    name: "jive-agentic-workflow-comment-answering",
    version: "0.4.0",
    repository: "https://github.com/jive-sh/jive-agentic-workflow-comment-answering",
  });
  const graph = at(registered, "graph");
  if (!isGraph(graph)) throw new Error("The workflow has no graph");
  const activity = activityOfGraph(graph);
  expect(activity.steps).toHaveLength(9);
  expect(activity.steps.every((step) => step.description)).toBe(true);
  expect(activity.steps.filter((step) => step.id === "decide")).toEqual([expect.objectContaining({ question: "What needs a response?" })]);
  expect(activity.steps.some((step) => step.id === "checkStyle")).toBe(false);
  expect(graph).not.toHaveProperty("resources");
  const component = platformOf(workflow);
  const fields = { source: "workflow-diagram", event: "comment", comment: "first" };
  const id = await t.mutation(component.tasks.create, { workflow, fields });
  const run = Option.getOrThrow(
    Option.fromNullOr(
      await t.mutation(component.worker.take, {
        worker: "original",
        steps: [{ workflow, step: "decide" }],
        leaseMs: 60_000,
      }),
    ),
  );
  expect(run).toMatchObject({ task: { id, fields } });
});

test("only skill refinement uses review and a same-version registration preserves a running judge", async () => {
  const workflow = skillRefinement.name;
  expect(installed.filter((definition) => Option.isSome(definition.maybeReview)).map((definition) => definition.name)).toEqual([workflow]);
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  });
  t.registerComponent(workflow, platformSchema, {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/workflows.ts": async () => workflows,
    "./platform/tasks.ts": async () => tasks,
    "./platform/worker.ts": async () => worker,
    "./platform/steps.ts": async () => steps,
    "./platform/proof.ts": async () => ({
      decisions: platformQuery({
        args: {},
        handler: async (ctx) => (await ctx.db.query("reviews").withIndex("by_creation_time").take(256)).map((row) => row.state.kind),
      }),
    }),
  });
  const component = platformOf(workflow);
  const { proof } = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[workflow]), isProof));
  // Changing only activity metadata and review settings needs no change of worker.
  const { events, steps: definitions, lines, ...base } = Struct.omit(skillRefinement.graph, ["title"]);
  const graph = {
    ...base,
    events: events.map((event) => (event.kind === "task" || event.kind === "request" ? { id: event.id, kind: event.kind } : event)),
    steps: definitions.map((step) => (Option.contains(maybeActivityOf(step), "decision") ? step : Struct.omit(step, ["activity"]))),
    lines: lines.map(Struct.omit(["guard"])),
  };
  const modelGroups = Option.getOrThrow(Option.fromUndefinedOr(skillRefinement.graph.modelGroups));
  const legacy = () => t.mutation(component.workflows.register, { graph, package: Option.getOrThrow(skillRefinement.package) });
  const enable = () =>
    t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
      workflow,
      hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    });
  const create = (item: string) => t.mutation(component.tasks.create, { workflow, fields: { item } });
  const read = (task: string): Promise<unknown> => t.query(component.tasks.get, { task });
  const take = async (step: string, task: string) => {
    const maybeGroup = Option.flatMap(
      Array.findFirst(definitions, (one) => one.id === step),
      (one) => Option.fromUndefinedOr(one.modelGroup),
    );
    const maybeChoice = Option.flatMap(maybeGroup, (group) => Option.flatMap(Record.get(modelGroups, group), ({ choices }) => Array.head(choices)));
    const result = Option.getOrThrow(
      Option.fromNullOr(
        await t.mutation(component.worker.take, {
          worker: "reviewer",
          leaseMs: 60_000,
          steps: [{ workflow, step, ...Record.getSomes({ modelChoice: Option.map(maybeChoice, (choice) => ({ ...choice, connector: "Fixture" })) }) }],
        }),
      ),
    );
    expect(result.task.id).toBe(task);
    return result.run;
  };
  const finish = (run: Awaited<ReturnType<typeof take>>, endState: string) => t.mutation(component.worker.complete, { workflow, run, endState });
  const draft = async (task: string) => {
    await finish(await take("draft", task), "drafted");
    await finish(await take("choose", task), "chosen");
    await finish(await take("retire", task), "retired");
    await finish(await take("ab", task), "written");
    return take("judge", task);
  };
  const start = async (task: string) => {
    await finish(await take("calibrate", task), "usable");
    await finish(await take("classify", task), "classified");
    return draft(task);
  };
  await legacy();
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  const first = await create("first");
  const judge = await start(first);
  const second = await create("queued");
  const before = await Promise.all([read(first), read(second)]);
  await enable();
  expect(await Promise.all([read(first), read(second)])).toEqual(before);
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
  const registered = makeFunctionReference<"query">("workflowView:workflow");
  expect(skillRefinement.graph).toHaveProperty("title", "Skill refinement");
  const current: unknown = await t.query(registered, { ...member, workflow });
  expect(at(current, "graph")).toEqual(skillRefinement.graph);
  expect(at(current, "package")).toEqual(Option.getOrThrow(skillRefinement.package));
  const activity = makeFunctionReference<"query">("workflowView:activityRuntime");
  const args = { workflow, asOf: Date.now() };
  await expect(t.query(activity, { ...args, sessionToken: "jive_org_unknown" })).rejects.toThrow("WorkflowAccessRefused");
  const live = await t.query(activity, { ...args, ...member });
  expect(live).toMatchObject({
    workflow: { running: [{ id: first }], queued: [{ id: second }], windows: { 168: { completed: 0 } } },
    steps: {
      judge: { running: [{ id: first }], windows: { 168: { finishedThrough: 0 } } },
      calibrate: { queued: [{ id: second }], windows: { 168: { completed: 1, finishedThrough: 0 } } },
    },
  });
  await finish(judge, "draftAgain");
  await finish(await draft(first), "winner");
  await finish(await take("install", first), "installed");
  expect(await read(first)).toMatchObject({ endedAs: "installed" });
  expect(await t.query(activity, { ...member, workflow, asOf: Date.now() })).toMatchObject({
    workflow: { running: [], queued: [{ id: second }], windows: { 168: { completed: 1 } } },
    steps: { judge: { windows: { 168: { completed: 1, finishedThrough: 1 } } } },
    ends: { installed: { windows: { 168: { completed: 1 } } } },
  });
  await finish(await start(second), "noWinner");
  expect(await read(second)).toMatchObject({ endedAs: "noWinner" });
  const third = await create("failure");
  await finish(await start(third), "failed");
  expect(await read(third)).toMatchObject({ endedAs: "failed" });
  const last = await create("rollback");
  const pending = await start(last);
  const retained = await Promise.all([read(first), read(second), read(last)]);
  await legacy();
  expect(at(await t.query(registered, { ...member, workflow }), "graph")).toEqual(graph);
  expect(await Promise.all([read(first), read(second), read(last)])).toEqual(retained);
  await finish(pending, "noWinner");
  expect(await read(last)).toMatchObject({ endedAs: "noWinner" });
  expect(await t.query(proof.decisions, {})).toEqual(["revision", "approval", "rejection", "failure"]);
  expect((await t.query(component.workflows.counts, { workflow })).budgets).toEqual({
    agents: { inUse: 0, limit: 1 },
    cpu: { inUse: 0, limit: 1 },
  });
});

test("all nine installed definitions retain their identities, labeled queues and member-only measurements", async () => {
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/workflows.ts": async () => installation,
    "./app/workflowView.ts": async () => workflowView,
  });
  const packages = {
    computeCheck: "jive-agentic-workflow-compute-check",
    computeAlwaysCheck: "jive-agentic-workflow-compute-check",
    computeMountCheck: "jive-agentic-workflow-compute-check",
    computeMirrorCheck: "jive-agentic-workflow-compute-check",
    commentAnswering: "jive-agentic-workflow-comment-answering",
    skillRefinement: "jive-agentic-workflow-skill-refinement",
    commandDocMaintenance: "jive-agentic-workflow-command-doc-maintenance",
    commandDocMaintenanceHourly: "jive-agentic-workflow-command-doc-maintenance",
    dependencyUpdates: "jive-agentic-workflow-dependency-updates",
  } as const;
  expect([...workflowNames].sort()).toEqual(Object.keys(packages).sort());
  expect(installed.map((one) => one.name).sort()).toEqual(Object.keys(packages).sort());
  for (const name of workflowNames) {
    t.registerComponent(name, platformSchema, {
      "./platform/_generated/api.ts": async () => ({}),
      "./platform/workflows.ts": async () => workflows,
      "./platform/tasks.ts": async () => tasks,
      "./platform/steps.ts": async () => steps,
      "./platform/worker.ts": async () => worker,
    });
  }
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
  const outsider = await session(t, { account: "outsider" });
  const graph = makeFunctionReference<"query">("workflowView:workflow");
  const activity = makeFunctionReference<"query">("workflowView:activityRuntime");
  const asOf = Date.now();
  for (const definition of installed) {
    const workflow = definition.name;
    const name = Option.getOrThrow(Record.get<string, string>(packages, workflow));
    const version = workflow === "commentAnswering" ? "0.4.0" : Option.getOrThrow(Record.get<string, string>(manifest.dependencies, name));
    await t.mutation(makeFunctionReference<"mutation">("workflows:registerOne"), {
      workflow,
      hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" },
    });
    await expect(t.query(graph, { ...outsider, workflow })).rejects.toThrow("WorkflowAccessRefused");
    await expect(t.query(activity, { ...outsider, workflow, asOf })).rejects.toThrow("WorkflowAccessRefused");
    const registered: unknown = await t.query(graph, { ...member, workflow });
    expect(at(registered, "graph")).toEqual(definition.graph);
    expect(at(registered, "package")).toMatchObject({ name, version });
    const diagram = activityOfGraph(definition.graph);
    expect(diagram.edges.every((edge) => Option.exists(Option.fromUndefinedOr(edge.guard), (guard) => guard.trim() !== ""))).toBe(true);
    for (const step of diagram.steps) {
      expect(diagram.edges.some((edge) => edge.from === step.id)).toBe(true);
    }
    const runtime: unknown = await t.query(activity, {
      ...member,
      workflow,
      asOf,
    });
    expect(at(runtime, "asOf")).toBe(asOf);
    for (const hours of [1, 24, 168]) {
      expect(at(runtime, "workflow", "windows", hours, "completed")).toBe(0);
      for (const end of definition.graph.endStates) expect(at(runtime, "ends", end, "windows", hours, "completed")).toBe(0);
    }
    if (workflow !== "skillRefinement") continue;
    const groups = Option.getOrThrow(Option.fromUndefinedOr(skillRefinement.graph.modelGroups));
    expect(Object.keys(Option.getOrThrow(Option.fromUndefinedOr(skillRefinement.graph.resources))).sort()).toEqual(
      [...Option.getOrThrow(Record.get(workerModelResources, "skillRefinement"))].sort(),
    );
    for (const [id, group] of Object.entries(groups)) {
      expect(at(runtime, "modelGroups", id, "active")).toEqual(NOTHING);
      expect(at(runtime, "modelGroups", id, "choices")).toEqual(group.choices.map(({ model }) => expect.objectContaining({ name: model, windows: NOTHING })));
    }
    for (const step of skillRefinement.graph.steps) {
      const maybeKind = step.kind === "agent" ? Option.some<unknown>("agent") : maybeActivityOf(step);
      if (!Option.contains(maybeKind, "agent") && !Option.contains(maybeKind, "decision")) continue;
      const maybeGroup = Option.flatMap(Option.fromUndefinedOr(step.modelGroup), (group) => Record.get(groups, group));
      expect(Option.map(maybeGroup, ({ kind }): unknown => kind)).toEqual(maybeKind);
    }
  }
});
