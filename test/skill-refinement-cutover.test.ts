import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { componentsGeneric, type ApiFromModules, type PaginationOptions } from "convex/server";
import { v } from "convex/values";
import { defineTestApp, type ComponentRegistration } from "convex-test";
import { Array, Option, Predicate, Record, Schema } from "effect";
import { lineIdOf } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { mutation } from "@jive-sh/workflow-platform/component/_generated/server.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { workflowFunctions } from "jive-abstract-organization/app/index.js";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { skillRefinement as previous } from "../.files/legacy/v07/generated/workflows";
import { skillRefinement as deployed } from "../.files/legacy/v08/generated/workflows";
import manifest from "../package.json";
import { organization, workerModelResources } from "../src/convex/installed";
import schema from "../src/convex/schema";
import { guardedRegistration } from "../src/convex/skillRefinementRegistration";
import * as workers from "../src/convex/workers";
import * as installation from "../src/convex/workflows";
import * as workflowView from "../src/convex/workflowView";
import { runManagedTurn } from "../src/recovery/skillRefinement";
import { at, NOTHING, recordOf } from "./answers";
import { modelGroups, offers, platformModules } from "./refinement-platform";

const workflow = skillRefinement.name;
const version = manifest.dependencies["jive-agentic-workflow-skill-refinement"];
const issuer = "https://fixture.convex.site";
const maybeOriginalIssuer = Option.fromUndefinedOr(process.env["CONVEX_SITE_URL"]);
beforeEach(() => {
  process.env["CONVEX_SITE_URL"] = issuer;
});
afterEach(() => {
  if (Option.isSome(maybeOriginalIssuer)) process.env["CONVEX_SITE_URL"] = maybeOriginalIssuer.value;
  else delete process.env["CONVEX_SITE_URL"];
  setSystemTime();
});

const isPagination = (options: unknown): options is PaginationOptions => Predicate.hasProperty(options, "cursor");
/** The first page of a list. Convex reads a cursor that is null as the start. */
const firstPage = (numItems: number) => Option.getOrThrow(Option.liftPredicate(isPagination)({ cursor: NOTHING, numItems }));

const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
/** Ended timer turns, as rows, on a workflow whose places platform 5.6 hasn't counted yet: what its first deploy finds. */
const endedTurns = mutation({
  args: { count: v.number() },
  handler: async (ctx, { count }) => {
    for (let i = 0; i < count; i++) {
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [], endedAs: "checked" });
      await ctx.db.insert("flows", { workflow, task, startedBy: "timer.5.minute", place: "end:checked", enteredAt: i });
    }
    const maybeCounted = Option.fromNullOr(
      await ctx.db
        .query("placeCountState")
        .withIndex("by_workflow", (q) => q.eq("workflow", workflow))
        .unique(),
    );
    if (Option.isSome(maybeCounted)) await ctx.db.delete(maybeCounted.value._id);
  },
});
type Platform = ComponentApi & ApiFromModules<{ history: { endedTurns: typeof endedTurns } }>;
const register: ComponentRegistration<Platform> = (t, name) =>
  t.registerComponent(name, platformSchema, { ...platformModules, "./platform/history.ts": async () => ({ endedTurns }) });

// A rollback changes the workflow pin while keeping the upgraded organization and its claim and registration checks.
function rollback(target: typeof deployed | typeof previous) {
  const functions = workflowFunctions({
    workflowNames: [workflow],
    workflows: [{ ...target, maybeReview: Option.none(), runnableSteps: {} }],
    workerModelResources,
    components: componentsGeneric(),
    connectors: { organization, installed: [] },
    otherUses: [],
  });
  return { ...functions, registerOne: guardedRegistration(target), registerDefinition: functions.registerOne };
}

async function fixture(direction: "upgrade" | "rollback" = "upgrade", legacy: typeof deployed | typeof previous = deployed) {
  const app = defineTestApp({ schema, components: { skillRefinement: { register } } });
  const component = app.components.skillRefinement;
  const { api, internal, createTest } = app.defineModules({
    workflows: direction === "upgrade" ? installation : rollback(legacy),
    workers,
    workflowView,
  });
  const t = createTest({ transactionLimits: true });
  const before = direction === "upgrade" ? legacy : skillRefinement;
  await t.mutation(component.workflows.register, { graph: before.graph, package: Option.getOrThrow(before.package), hooks });
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  await t.run(async (ctx) => {
    for (const account of ["member", "other"]) {
      await ctx.db.insert("organizationTeamMemberships", {
        organization,
        account,
        team: "engineering",
        addedBy: "owner",
        addedAt: Date.now(),
      });
    }
  });
  const identity = {
    issuer,
    subject: "member",
    organization,
    purpose: "work",
    workerKind: "managed",
    device: "machine",
    deviceName: "machine",
    workflows: [workflow],
  };
  const device = t.withIdentity(identity);
  const member = (subject = "member") => t.withIdentity({ issuer: "https://api.jive.sh", subject, organization, role: "member" });
  const claim = (step: string) => ({ steps: [{ workflow, step }], leaseMs: 60_000 });
  const create = (event: string) =>
    t.mutation(internal.workflows.createTask, {
      workflow,
      event,
      fields: { item: event, machine: "machine", earlierTries: true },
      files: [
        { name: "item.md", ref: "feedback" },
        { name: "earlier-tries.md", ref: "prior" },
      ],
    });
  const queued = async (step: string) =>
    (
      await t.query(component.places.tasksAt, {
        workflow,
        place: { inFrontOf: step },
        paginationOpts: firstPage(10),
      })
    ).page;
  const tick = async () => {
    const { generation } = await t.query(component.tasks.migrationOwner, { workflow });
    await t.mutation(internal.workflows.timerTurnDue, { workflow, event: "timer.5.minute", generation });
  };
  return {
    t,
    component,
    create,
    queued,
    tick,
    /** Takes work as a worker that doesn't say its package's version, one that does, and one that offers its models too. */
    take: (step: string): Promise<unknown> => device.mutation(api.workers.take, claim(step)),
    takeAs: (step: string, reported: string): Promise<unknown> =>
      device.mutation(api.workers.take, { ...claim(step), packageVersions: { [workflow]: reported } }),
    takeOffering: (step: string, reported: string, modelOffers: typeof offers): Promise<unknown> =>
      device.mutation(api.workers.take, { ...claim(step), packageVersions: { [workflow]: reported }, modelGroups: true, modelOffers }),
    takeOnOtherDevice: (modelOffers: typeof offers): Promise<unknown> =>
      t.withIdentity({ ...identity, device: "second", deviceName: "second" }).mutation(api.workers.take, {
        worker: "machine",
        steps: [{ workflow, step: "calibrate" }],
        leaseMs: 60_000,
        packageVersions: { [workflow]: version },
        modelGroups: true,
        modelOffers,
      }),
    heartbeat: (run: string) => device.mutation(api.workers.heartbeat, { workflow, run, leaseMs: 60_000 }),
    workerState: () =>
      t.run(async (ctx) => ({
        bindings: await ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256),
        reports: await ctx.db.query("workerModelReports").withIndex("by_creation_time").take(256),
        runs: await ctx.db.query("workerRuns").withIndex("by_creation_time").take(256),
        claims: await ctx.db.query("modelRunClaims").withIndex("by_creation_time").take(256),
      })),
    activity: (subject = "member"): Promise<unknown> => member(subject).query(api.workflowView.activityRuntime, { workflow, asOf: Date.now() }),
    steps: (step: string): Promise<unknown> =>
      member().query(api.workflowView.stepRuns, {
        workflow,
        step,
        paginationOpts: firstPage(20),
      }),
    resource: (run: string, step: string, resource: string) => t.query(internal.workflows.resourceOfRun, { workflow, run, step, resource }),
    workerActivity: () => device.query(api.workflowView.activityRuntime, { workflow, asOf: Date.now() }),
    unmanaged: (): Promise<unknown> =>
      t
        .withIdentity({
          issuer: "https://api.jive.sh",
          subject: "member",
          organization,
          purpose: "work",
          device: "machine",
          deviceName: "machine",
          workflows: [workflow],
        })
        .mutation(api.workers.take, {
          steps: [{ workflow, step: "calibrate" }],
          leaseMs: 60_000,
          packageVersions: { [workflow]: version },
          modelGroups: true,
          modelOffers: offers,
        }),
    unauthorized: () =>
      t.withIdentity({ ...identity, workflows: ["computeCheck"] }).mutation(api.workers.take, {
        steps: [{ workflow, step: "calibrate" }],
        leaseMs: 60_000,
        packageVersions: { [workflow]: version },
        modelGroups: true,
        modelOffers: offers,
      }),
    change: () => t.mutation(internal.workflows.registerOne, { workflow, hooks }),
    read: (task: string): Promise<unknown> => t.query(component.tasks.get, { task }),
    counts: () => t.query(component.workflows.counts, { workflow }),
    registered: (): Promise<unknown> => t.query(component.workflows.get, { workflow }),
    /** What the platform lists for an upgrade of these lines, or null. */
    pending: (lines: ReadonlyArray<string>): Promise<unknown> => t.query(component.places.pendingForUpgrade, { workflow, lines: [...lines] }),
  };
}

test("the deployed queues, files, budgets and five-minute turn survive registration and only a compatible worker can claim", async () => {
  const f = await fixture();
  const feedback = await f.create("task");
  const request = await f.create("request");
  await f.tick();
  const snapshot = async () => Promise.all([f.read(feedback), f.read(request), f.queued("calibrate"), f.queued("requeueDue")]);
  const before = await snapshot();
  expect(before[2]).toHaveLength(2);
  expect(before[3]).toHaveLength(1);
  expect(await f.registered()).toMatchObject({ package: { version: "0.8.0" } });
  expect(await f.takeOffering("calibrate", version, offers)).toBeNull();
  await f.change();
  const current = await f.registered();
  expect(at(current, "package", "version")).toBe(version);
  expect(at(current, "graph", "events")).toContainEqual(expect.objectContaining({ kind: "timer", everyMs: 300_000 }));
  expect(at(current, "budgets")).toEqual({ agents: 1, cpu: 1 });
  await f.tick();
  for (const step of ["calibrate", "requeueDue"]) {
    expect(await f.take(step)).toBeNull();
    expect(await f.takeAs(step, "0.8.0")).toBeNull();
    expect(await f.takeOffering(step, "0.9.0", offers)).toBeNull();
  }
  expect(await snapshot()).toEqual(before);
  const taken = await f.takeOffering("calibrate", version, offers);
  expect(at(taken, "task", "id")).toBe(feedback);
  expect(Schema.decodeUnknownSync(skillRefinement.task.fields)(at(taken, "task", "fields"))).toMatchObject({ item: "task", earlierTries: true });
  expect(at(await f.takeAs("requeueDue", version), "task", "id")).toBe(at(before, 3, 0, "task"));
});

test("0.7 work blocks registration until it finishes and keeps its A/B visit off both current inputs", async () => {
  const f = await fixture("upgrade", previous);
  const task = await f.create("task");
  const unchanged = async () => {
    const before = await f.read(task);
    await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
    expect(await f.read(task)).toEqual(before);
    expect(await f.registered()).toMatchObject({ package: { version: "0.7.0" } });
  };
  for (const { step, endState } of [
    { step: "calibrate", endState: "usable" },
    { step: "classify", endState: "classified" },
    { step: "draft", endState: "drafted" },
    { step: "choose", endState: "chosen" },
    { step: "ab", endState: "written" },
  ]) {
    // Calibration was already running before the upgrade. Only later work can be drained.
    const run =
      step === "calibrate"
        ? Option.getOrThrow(Option.fromNullOr(await f.t.mutation(f.component.worker.take, { steps: [{ workflow, step }], worker: "machine", leaseMs: 60_000 })))
            .run
        : String(at(await f.takeAs(step, "0.7.0"), "run"));
    await unchanged();
    await f.t.mutation(f.component.worker.complete, { workflow, run, endState });
    await unchanged();
  }
  const run = String(at(await f.takeAs("judge", "0.7.0"), "run"));
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "noWinner" });
  const oldInput = lineIdOf({ from: { step: "choose", endState: "chosen" }, to: { step: "ab" } });
  expect(at(await f.activity(), "edges", oldInput, "windows", 24)).toMatchObject({ finishedThrough: 1 });
  await f.change();
  const current = await f.activity();
  expect(current).not.toHaveProperty(["edges", oldInput]);
  for (const hours of [24, 168] as const) {
    expect(at(current, "workflow", "windows", hours, "completed")).toBe(1);
    expect(at(current, "ends", "noWinner", "windows", hours, "completed")).toBe(1);
    expect(at(current, "steps", "ab", "windows", hours)).toMatchObject({ finishedThrough: 1 });
    for (const from of [
      { step: "draft", endState: "covered" },
      { step: "retire", endState: "retired" },
    ]) {
      const input = lineIdOf({ from, to: { step: "ab" } });
      expect(at(current, "edges", input, "windows", hours)).toMatchObject({ finishedThrough: 0 });
    }
  }
});

test("an interrupted step with no lease still blocks the upgrade", async () => {
  const f = await fixture();
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow });
  const task = await f.t.mutation(f.component.tasks.importTask, {
    workflow,
    owner,
    sourceId: "interrupted",
    startedBy: "task",
    fields: { item: "unfinished", machine: "machine" },
    at: { step: "calibrate", from: lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } }) },
    enteredAt: Date.now(),
    notes: [],
  });
  expect((await f.counts()).budgets.agents.inUse).toBe(0);
  const before = await f.read(task);
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await f.read(task)).toEqual(before);
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false });
  const waiting = await f.create("task");
  expect(await f.takeOffering("calibrate", version, offers)).toBeNull();
  const resumed = await f.takeAs("calibrate", "0.8.0");
  expect(at(resumed, "task", "id")).toBe(task);
  expect(resumed).not.toHaveProperty("modelChoice");
  await f.t.mutation(f.component.worker.complete, { workflow, run: String(at(resumed, "run")), endState: "notUsable" });
  expect(await f.takeAs("calibrate", "0.8.0")).toBeNull();
  await f.change();
  expect(at(await f.takeOffering("calibrate", version, offers), "task", "id")).toBe(waiting);
});

test("a running step holds the change behind 4,200 ended turns too, which an organization has after two weeks", async () => {
  const f = await fixture();
  const task = await f.create("task");
  await f.t.mutation(f.component.worker.take, { worker: "machine", steps: [{ workflow, step: "calibrate" }], leaseMs: 60_000 });
  for (let batch = 0; batch < 10; batch++) await f.t.mutation(f.component.history.endedTurns, { count: 420 });
  const before = await f.read(task);
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await f.registered()).toMatchObject({ package: { version: "0.8.0" } });
  expect(await f.read(task)).toEqual(before);
}, 30_000);

test("a rollback waits for grouped work to end and rejects mismatched workers after switching", async () => {
  const f = await fixture("rollback");
  await f.create("task");
  const waiting = await f.create("request");
  const drafting = Option.getOrThrow(Record.get(modelGroups, "drafting"));
  const { run } = Option.getOrThrow(
    Option.fromNullOr(
      await f.t.mutation(f.component.worker.take, {
        worker: "machine",
        leaseMs: 60_000,
        steps: [
          {
            workflow,
            step: "calibrate",
            modelChoice: {
              ...Option.getOrThrow(Array.head(drafting.choices)),
              connector: "Fixture",
            },
          },
        ],
      }),
    ),
  );
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "notUsable" });
  await f.change();
  expect(await f.registered()).toMatchObject({ package: { version: "0.8.0" } });
  expect((await f.counts()).ends).toContainEqual({ end: "judgeNotCalibrated", tasks: 1 });
  expect(await f.takeOffering("calibrate", version, offers)).toBeNull();
  expect(await f.take("calibrate")).toBeNull();
  expect(at(await f.takeAs("calibrate", "0.8.0"), "task", "id")).toBe(waiting);
});

test("the recovery worker reports the pinned 0.7 package and never offers to start a pass or a timer", async () => {
  const Call = Schema.Struct({ path: Schema.String, args: Schema.Unknown });
  const calls = Array.empty<string>();
  const unexpected = () => {
    throw new Error("An idle recovery turn must not read files or run inference");
  };
  const result = await runManagedTurn({
    deployment: new URL("https://fixture.convex.cloud"),
    worker: "machine",
    token: async () => "fixture",
    cacheRoot: ".files/unused",
    filesForRun: unexpected,
    skillSync: unexpected,
    jev: { model: "fixture", apiKey: unexpected },
    writer: { runsOn: "fixture", write: unexpected },
    request: Object.assign(
      async (url: string | URL | Request, init: RequestInit = {}) => {
        const request = new Request(url, init);
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Bearer fixture"));
        const call = Schema.decodeUnknownSync(Call)(await request.json());
        calls.push(call.path);
        if (call.path === "workers:take") {
          expect(call.args).toEqual([
            {
              worker: "machine",
              leaseMs: 120_000,
              packageVersions: { skillRefinement: "0.7.0" },
              steps: ["classify", "draft", "choose", "ab", "judge", "install"].map((step) => ({ workflow, step })),
            },
          ]);
        }
        return Response.json({ status: "success", value: call.path === "workers:budgets" ? [] : NOTHING });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect(calls).toEqual(["workers:budgets", "workers:take"]);
  expect(result.worked).toBe(false);
});

test("only an authorized, version-matched worker can offer local models and none grant remote access", async () => {
  const f = await fixture();
  await f.change();
  const id = await f.create("task");
  const before = await f.read(id);
  await expect(f.unauthorized()).rejects.toThrow();
  await expect(f.workerActivity()).rejects.toThrow("WorkflowAccessRefused");
  expect(await f.unmanaged()).toBeNull();
  expect(at(await f.activity(), "modelGroups", "drafting", "active")).toBeNull();
  expect(await f.takeOffering("calibrate", "0.8.0", offers)).toBeNull();
  expect(await f.takeAs("calibrate", version)).toBeNull();
  expect(
    await f.takeOffering(
      "calibrate",
      version,
      offers.filter((one) => one.resource !== "jev"),
    ),
  ).toBeNull();
  expect(
    await f.takeOffering(
      "calibrate",
      version,
      offers.map((one) => ({ ...one, model: "unknown" })),
    ),
  ).toBeNull();
  expect(await f.read(id)).toEqual(before);
  const available = offers.map((one) => ({ ...one, available: one.resource !== "writer1" })).reverse();
  const taken = await f.takeOffering("calibrate", version, available);
  const run = String(at(taken, "run"));
  const writer = Option.getOrThrow(Array.findFirst(offers, (one) => one.resource === "writer2"));
  expect(at(taken, "task", "id")).toBe(id);
  expect(at(taken, "modelChoice")).toEqual({ resource: "writer2", model: writer.model, connector: writer.connector });
  expect(Object.keys(recordOf(at(taken, "resources"))).sort()).toEqual(["jev", "writer2"]);
  for (const resource of ["writer1", "writer2", "jev"]) {
    expect(await f.resource(run, "calibrate", resource)).toMatchObject({ status: "refused" });
  }
  const records = await f.steps("calibrate");
  expect(at(records, "page", 0, "modelChoice")).toEqual({ model: writer.model, connector: writer.connector });
  await f.t.mutation(f.component.worker.complete, { workflow, run, endState: "usable" });
  expect(
    await f.takeOffering(
      "classify",
      version,
      offers.filter((one) => one.resource !== "jev"),
    ),
  ).toBeNull();
  const classifier = await f.takeOffering("classify", version, offers);
  expect(at(classifier, "modelChoice")).toMatchObject({ resource: "jev", model: "jev-latest" });
  expect(Object.keys(recordOf(at(classifier, "resources")))).toEqual(["jev"]);
  expect(await f.resource(String(at(classifier, "run")), "classify", "jev")).toMatchObject({ status: "refused" });
});

test("a second device cannot claim using another device's offer or bind the run to the supplied worker name", async () => {
  const f = await fixture();
  await f.change();
  expect(await f.takeOffering("calibrate", version, offers)).toBeNull();
  const id = await f.create("task");
  expect(await f.takeOnOtherDevice([])).toBeNull();
  const own = offers.map((offer) => ({ ...offer, connector: "Second " + offer.resource }));
  const taken = await f.takeOnOtherDevice(own);
  const run = String(at(taken, "run"));
  expect(at(taken, "task", "id")).toBe(id);
  expect(at(taken, "modelChoice", "connector")).toBe("Second writer1");
  const state = await f.workerState();
  expect(state.bindings).toEqual([]);
  // The platform keeps one report per device: the first device's own stays beside this one.
  expect(state.reports).toMatchObject([
    { account: "member", device: "machine", version },
    { account: "member", device: "second", version },
  ]);
  expect(state.runs).toMatchObject([{ run, device: "second" }]);
  expect(state.claims).toMatchObject([
    {
      run,
      connection: JSON.stringify(["worker", "member", "second"]),
      instance: "writer1",
    },
  ]);
  await expect(f.heartbeat(run)).rejects.toThrow("RunNotYours");
  expect(await f.workerState()).toEqual(state);
});

test("a member sees the latest reading only for their account, and a saved reading cannot authorize work", async () => {
  const f = await fixture();
  await f.change();
  const now = Date.now();
  setSystemTime(now);
  expect(await f.takeOffering("calibrate", version, offers)).toBeNull();
  const own = await f.activity();
  expect(at(own, "modelGroups", "drafting", "active")).toBe(0);
  expect(at(own, "modelGroups", "drafting", "choices", 0)).toMatchObject({
    connector: "Fixture writer1",
    windows: [{ window: "Weekly", remainingPercent: 63 }],
  });
  const unrelated = await f.activity("other");
  expect(at(unrelated, "modelGroups", "drafting", "active")).toBeNull();
  expect(at(unrelated, "modelGroups", "drafting", "choices", 0)).not.toHaveProperty("connector");
  expect(at(unrelated, "modelGroups", "drafting", "choices", 0, "windows")).toBeNull();
  const id = await f.create("task");
  expect(await f.takeAs("calibrate", version)).toBeNull();
  setSystemTime(now + 600_000);
  const expired = await f.activity();
  expect(at(expired, "modelGroups", "drafting", "active")).toBeNull();
  expect(at(expired, "modelGroups", "drafting", "choices", 0)).not.toHaveProperty("connector");
  expect(at(await f.queued("calibrate"), 0, "task")).toBe(id);
});

test("a 0.8 worker can finish a queued step after an upgrade is held without receiving new model grants", async () => {
  const f = await fixture();
  const id = await f.create("task");
  const active = Option.getOrThrow(
    Option.fromNullOr(
      await f.t.mutation(f.component.worker.take, {
        worker: "machine",
        steps: [{ workflow, step: "calibrate" }],
        leaseMs: 60_000,
      }),
    ),
  );
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  await f.t.mutation(f.component.worker.complete, { workflow, run: active.run, endState: "usable" });
  const waiting = await f.create("request");
  await f.tick();
  const queue = await f.queued("requeueDue");
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await f.takeAs("calibrate", "0.8.0")).toBeNull();
  expect(await f.takeOffering("classify", version, offers)).toBeNull();
  expect(await f.takeAs("requeueDue", "0.8.0")).toBeNull();
  const legacy = await f.takeAs("classify", "0.8.0");
  expect(at(legacy, "task", "id")).toBe(id);
  expect(legacy).not.toHaveProperty("modelChoice");
  expect(legacy).not.toHaveProperty("resources");
  await f.t.mutation(f.component.worker.complete, { workflow, run: String(at(legacy, "run")), endState: "failed" });
  await f.change();
  expect(await f.read(id)).toMatchObject({ endedAs: "failed" });
  expect(await f.queued("requeueDue")).toEqual(queue);
  expect(at(await f.takeOffering("calibrate", version, offers), "task", "id")).toBe(waiting);
});

const waitingRoutes = [
  ["classify", "classified", "draft", 46],
  ["draft", "drafted", "choose", 4],
  ["draft", "draftAgain", "draft", 8],
  ["choose", "chosen", "retire", 4],
  ["retire", "retired", "ab", 24],
  ["ab", "written", "judge", 1],
] as const;

// The release check reads file references. The worker checks each file's content before replay.
function pendingInput(step: string, endState: string, next: string, index: number) {
  const key = "item-" + index;
  const sha = "a".repeat(64);
  const classified = {
    skill: "fixture",
    section: "test",
    sectionConfidence: 1,
    kind: "correction",
    kindConfidence: 1,
    jevModel: "jev-latest",
  };
  const draft = {
    skill: "fixture",
    file: "draft.json",
    sha,
    draftedOn: sha,
    candidates: [{ summary: "example", applies: true, why: "" }],
  };
  const names = ["item.md", "progress.json"];
  if (step !== "classify") names.push("draft.json");
  if (step === "ab" || step === "judge") names.push("replies.json");
  if (step === "judge") names.push("judged.json");
  return {
    sourceId: key,
    workflow,
    startedBy: "task",
    enteredAt: index + 1,
    at: { line: lineIdOf({ from: { step, endState }, to: { step: next } }) },
    fields: {
      item: key,
      machine: "machine",
      inputs: sha,
      progressSha: sha,
      round: 1,
      classified,
      ...(step !== "classify" && { draft }),
      ...(!["classify", "draft"].includes(step) && { chosenCases: ["case"] }),
      ...(step === "judge" && { ranked: { file: "judged.json", sha, winner: 1, why: "verified" } }),
    },
    files: names.map((name) => ({ name, ref: key + "-" + name })),
    notes: [],
  };
}

test("registering 0.11.0 leaves all 87 compatible 0.8 queue entries in place, including delayed retries", async () => {
  const f = await fixture();
  expect(await f.registered()).toMatchObject({ version: "eb7880a6" });
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow });
  const lines = Array.empty<string>();
  let index = 0;
  const now = Date.now();
  for (const [step, endState, next, count] of waitingRoutes) {
    lines.push(lineIdOf({ from: { step, endState }, to: { step: next } }));
    for (let i = 0; i < count; i++) {
      await f.t.mutation(f.component.tasks.importTask, {
        owner,
        ...pendingInput(step, endState, next, index++),
        notBefore: now + 3_600_000,
      });
    }
  }
  const snapshot = () => f.pending(lines);
  const before = await snapshot();
  expect(before).toHaveLength(87);
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false });
  const entry = await f.create("task");
  await f.tick();
  const timer = await f.queued("requeueDue");
  expect(timer).toHaveLength(1);
  await f.change();
  expect(await f.registered()).toMatchObject({ package: { version: version } });
  expect(await snapshot()).toEqual(before);
  expect(at(await f.queued("calibrate"), 0, "task")).toBe(entry);
  expect(await f.queued("requeueDue")).toEqual(timer);
  expect(await f.takeOffering("draft", version, offers)).toBeNull();
  setSystemTime(now + 3_600_001);
  expect(at(await f.takeOffering("draft", version, offers), "task", "id")).toBe(at(before, 0, "task"));
}, 30_000);

test("one incompatible checkpoint holds the whole 0.8 registration and preserves every queue", async () => {
  const f = await fixture();
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow });
  const good = pendingInput("classify", "classified", "draft", 0);
  const bad = pendingInput("ab", "written", "judge", 1);
  bad.files = bad.files.filter((file) => file.name !== "replies.json");
  for (const input of [good, bad]) await f.t.mutation(f.component.tasks.importTask, { owner, ...input });
  const snapshot = async () => ({
    registration: await f.registered(),
    counts: await f.counts(),
    workers: await f.workerState(),
    owner: await f.t.query(f.component.tasks.migrationOwner, { workflow }),
    queues: await f.pending([good.at.line, bad.at.line]),
  });
  const before = await snapshot();
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await f.registered()).toMatchObject({ package: { version: "0.8.0" } });
  expect(await snapshot()).toEqual(before);
});

test("Install stays on its original worker even when the ranked fields and file references are valid", async () => {
  const f = await fixture();
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
  const owner = await f.t.query(f.component.tasks.migrationOwner, { workflow });
  const input = pendingInput("judge", "winner", "install", 1);
  for (const { task } of [deployed, skillRefinement]) {
    const stored = Schema.encodeUnknownSync(task.fields)(Schema.decodeUnknownSync(task.fields)(input.fields));
    expect(stored).toMatchObject({ ranked: { winner: 1 } });
  }
  const task = await f.t.mutation(f.component.tasks.importTask, { owner, ...input });
  const before = await f.read(task);
  await expect(f.change()).rejects.toThrow("SkillRefinementInProgress");
  expect(await f.read(task)).toEqual(before);
});
