import { convexTest } from "convex-test";
import {
  defineSchema,
  internalMutationGeneric,
  internalQueryGeneric,
  internalActionGeneric,
  makeFunctionReference,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type FunctionReturnType,
  type WithoutSystemFields,
} from "convex/server";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { v } from "convex/values";
import { Array, Option, Record, Schema, Struct } from "effect";
import * as computeProof from "../dist/convex/computeProof";
import schema from "../dist/convex/schema";
import { NOTHING } from "./answers";
import {
  begin,
  component,
  complete,
  localConnection,
  MOUNT,
  owner,
  plan,
  pool,
  registration,
  resourceCall,
  startStep,
  submission,
  submit,
  unbound,
  vpcId,
  workflow,
  type Fixture,
} from "./compute-fixture";

/**
 * The compute proof at each of its stages, as the real flow leaves it: every row it reads and every answer it is given.
 * A test changes one thing in a copy and lets the proof's own functions read it.
 */

type Model = DataModelFromSchemaDefinition<typeof schema>;
type Row<Table extends keyof Model> = WithoutSystemFields<Model[Table]["document"]>;
type Task = NonNullable<FunctionReturnType<ComponentApi["tasks"]["get"]>>;
type Run = NonNullable<FunctionReturnType<ComponentApi["worker"]["runOf"]>>;
type Registered = NonNullable<FunctionReturnType<ComponentApi["workflows"]["get"]>>;
export type Step = "seedInputs" | "onMountedMachine" | "cleanupInputs";

/** What a workflow's resource is bound to, or why the run may not use it, as `workflows:resourceOfRun` answers. */
interface Input {
  status: string;
  bound: { connection: string; instance: string; provider: string; type: string; immutableId: string };
}
const Input = Schema.Struct({
  status: Schema.String,
  bound: Schema.Struct({ connection: Schema.String, instance: Schema.String, provider: Schema.String, type: Schema.String, immutableId: Schema.String }),
});

export interface Stage {
  /** The step whose machine is live, its run and its worker. */
  readonly step: Step;
  readonly run: string;
  proofs: Array<Row<"computeProofs">>;
  launches: Array<Row<"computeLaunches">>;
  bindings: Array<Row<"resourceBindings">>;
  preparations: Array<Row<"computePreparation">>;
  leases: Array<Row<"workerRuns">>;
  /** What the platform's component answers: each run by its id, and the task and the registered workflow, where there is one. */
  runs: Record<string, Run>;
  tasks: Array<Task>;
  registrations: Array<Registered>;
  input: Input;
  counts: { lines: Array<{ tasks: number }>; steps: Array<{ tasks: number }> };
  /** What DigitalOcean says of the live machine. */
  placement: { status: string; dropletId: number; region: string; vpcId: string };
}

const without = <Document extends { _id: unknown; _creationTime: number }>({ _id, _creationTime, ...row }: Document) => row;
const NO_INPUT = { status: "refused", bound: { connection: "", instance: "", provider: "", type: "", immutableId: "" } };
async function stageOf(
  t: Fixture,
  { step, run, task, earlier }: { readonly step: Step; readonly run: string; readonly task: string; readonly earlier: ReadonlyArray<string> },
): Promise<Stage> {
  const rows = await t.run(async (ctx) => ({
    proofs: (await ctx.db.query("computeProofs").withIndex("by_creation_time").take(256)).map(without),
    // The scheduled job of a launch is a row of this database alone.
    launches: (await ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256)).map(without).map(Struct.omit(["job"])),
    bindings: (await ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256)).map(without),
    preparations: (await ctx.db.query("computePreparation").withIndex("by_creation_time").take(256)).map(without),
    leases: (await ctx.db.query("workerRuns").withIndex("by_creation_time").take(256)).map(without),
  }));
  const runs = Record.getSomes(
    Record.fromEntries(
      await Promise.all([...earlier, run].map(async (id) => [id, Option.fromNullOr(await t.query(component.worker.runOf, { run: id }))] as const)),
    ),
  );
  const input: unknown = await t.query(makeFunctionReference<"query">("workflows:resourceOfRun"), { workflow, step, run, resource: "inputs" });
  return {
    ...rows,
    step,
    run,
    runs,
    tasks: Option.toArray(Option.fromNullOr(await t.query(component.tasks.get, { task }))),
    registrations: Option.toArray(Option.fromNullOr(await t.query(component.workflows.get, { workflow }))),
    input: Option.match(Schema.decodeUnknownOption(Input)(input), { onNone: () => NO_INPUT, onSome: ({ status, bound }) => ({ status, bound: { ...bound } }) }),
    counts: { lines: [], steps: [] },
    placement: { status: "found", dropletId: 10, region: "nyc2", vpcId },
  };
}

const place = { resource: "machines", module: "workers", function: "getPlacement" };

/** The proof from its first step to its last: each step while its machine is live and hasn't been placed, then the end of the task. */
export async function proofStages(): Promise<Readonly<Record<Step | "ended", Stage>>> {
  const t = await unbound();
  await t.mutation(component.workflows.register, registration);
  await t.mutation(begin, plan);
  const task = String(await t.mutation(submit, submission));
  const earlier = Array.empty<string>();
  const live = async (step: Step, end: (started: Awaited<ReturnType<typeof startStep>>) => Promise<Record<string, unknown>>) => {
    const started = await startStep(t, { task, step });
    const { signed, run } = started;
    const stage = await stageOf(t, { step, run, task, earlier });
    await signed.action(resourceCall, { ...place, run });
    await signed.mutation(complete, { workflow, run, ...(await end(started)) });
    earlier.push(run);
    return stage;
  };
  const seedInputs = await live("seedInputs", async () => ({ endState: "seeded" }));
  const onMountedMachine = await live("onMountedMachine", async ({ signed, run, worker }) => {
    const file = { name: "machine.json", ref: String(await t.run((ctx) => ctx.storage.store(new Blob(["{}"])))) };
    await signed.mutation(makeFunctionReference<"mutation">("workers:recordFile"), { run, ...file, size: 2 });
    return { endState: "checked", fields: { ...owner, requestedBy: plan.job, machine: worker }, files: [file], note: "Known bytes, refused write (EROFS)" };
  });
  const cleanupInputs = await live("cleanupInputs", async () => ({ endState: "cleaned" }));
  await t.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow });
  await t.finishAllScheduledFunctions(() => {});
  const last = Option.getOrThrow(Array.last(earlier));
  return { seedInputs, onMountedMachine, cleanupInputs, ended: await stageOf(t, { step: "cleanupInputs", run: last, task, earlier }) };
}

/** What the proof asked of the organization's workflows, and the task a new request makes. */
export interface Calls {
  readonly bound: Array<unknown>;
  readonly unbound: Array<unknown>;
  readonly created: Array<unknown>;
  readonly completed: Array<unknown>;
  readonly forwarded: Array<unknown>;
}
export const NEW_TASK = "new-task";
type Binding = Row<"resourceBindings">;

/** The proof's own functions over a stage. The platform, the connector and the workflow functions answer what the stage says. */
export async function replay(stage: Stage, { stores }: { readonly stores: (binding: Binding) => ReadonlyArray<Binding> } = { stores: (binding) => [binding] }) {
  const calls: Calls = { bound: [], unbound: [], created: [], completed: [], forwarded: [] };
  const orNothing = (maybe: Option.Option<unknown>): unknown => Option.getOrElse(maybe, () => NOTHING);
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/workflows.ts": async () => ({
      task: internalQueryGeneric({ args: { workflow: v.literal(workflow), task: v.string() }, handler: () => orNothing(Array.head(stage.tasks)) }),
      counts: internalQueryGeneric({ args: { workflow: v.literal(workflow) }, handler: () => stage.counts }),
      resourceOfRun: internalQueryGeneric({ args: v.any(), handler: () => stage.input }),
      callResource: internalActionGeneric({
        args: v.any(),
        handler: (_, args) => {
          calls.forwarded.push(args);
          return "forwarded";
        },
      }),
      complete: internalMutationGeneric({
        args: v.any(),
        handler: (_, args) => {
          calls.completed.push(args);
        },
      }),
      createTask: internalMutationGeneric({
        args: v.any(),
        handler: (_, args) => {
          calls.created.push(args);
          return NEW_TASK;
        },
      }),
      bindResource: internalMutationGeneric({
        args: { workflow: v.string(), resource: v.string(), connection: v.string(), instance: v.string(), immutableId: v.string() },
        handler: async (ctx, args) => {
          calls.bound.push(args);
          for (const binding of stores({ ...args, provider: "compute", type: "filesystem" })) await ctx.db.insert("resourceBindings", binding);
        },
      }),
      unbindResource: internalMutationGeneric({
        args: v.any(),
        handler: (_, args) => {
          calls.unbound.push(args);
        },
      }),
    }),
  });
  t.registerComponent(workflow, defineSchema({}), {
    "./platform/_generated/api.ts": async () => ({}),
    "./platform/worker.ts": async () => ({
      runOf: queryGeneric({ args: { run: v.string() }, handler: (_, { run }) => orNothing(Record.get(stage.runs, run)) }),
    }),
    "./platform/workflows.ts": async () => ({
      get: queryGeneric({ args: { workflow: v.literal(workflow) }, handler: () => orNothing(Array.head(stage.registrations)) }),
    }),
  });
  t.registerComponent(MOUNT, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/workers.ts": async () => ({
      getPlacement: internalActionGeneric({
        args: {
          connection: v.literal(localConnection),
          id: v.literal(pool),
          worker: v.string(),
          caller: v.object({ organization: v.literal("jive-sh"), holder: v.literal(`workflow:${workflow}`) }),
        },
        handler: () => stage.placement,
      }),
    }),
  });
  await t.run(async (ctx) => {
    for (const row of stage.proofs) await ctx.db.insert("computeProofs", row);
    for (const row of stage.launches) await ctx.db.insert("computeLaunches", row);
    for (const row of stage.bindings) await ctx.db.insert("resourceBindings", row);
    for (const row of stage.preparations) await ctx.db.insert("computePreparation", row);
    for (const row of stage.leases) await ctx.db.insert("workerRuns", row);
  });
  return Object.assign(t, { calls });
}
export type Replay = Awaited<ReturnType<typeof replay>>;
