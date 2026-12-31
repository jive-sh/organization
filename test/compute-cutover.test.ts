import { expect, test } from "bun:test";
import type { WorkflowGraph } from "@jive-sh/workflow-platform";
import { defineTestApp } from "convex-test";
import { defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { computeCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows";
import { Array, Option, Record } from "effect";
import manifest from "../package.json";
import * as computeLauncher from "../dist/convex/computeLauncher";
import { platformOf } from "../dist/convex/platform";
import schema from "../dist/convex/schema";
import { at, NOTHING } from "./answers";
import {
  begin,
  claim,
  complete,
  component,
  connection,
  createdShareId,
  disable,
  finish,
  fixture as makeFixture,
  identity,
  leaseMs,
  localConnection,
  machine,
  owner,
  plan,
  pool,
  registration,
  reservedShareId,
  resourceCall,
  share,
  submission,
  submit,
  take,
  vpcId,
  withComputeSessions,
  workflow,
  type Fixture,
} from "./compute-fixture";

const resource = "machines";
const fixture = (withProofBindings = true, attachments: ReadonlyArray<string> = [localConnection], proofGrants: Array<ReadonlyArray<string>> = []) =>
  makeFixture({ withProofBindings, attachments, proofGrants });

const steps = [{ workflow, step: "onMountedMachine" }];
const available = [{ resource, most: 1, steps: ["seedInputs", "onMountedMachine", "cleanupInputs"] }];
const other = { ...plan, fixture: "proof-123456789abcdef0123456789abcdef0", job: "43-1" };
withComputeSessions();

/** The one row of a table. */
const onlyRow = (t: Fixture, table: "computeProofs" | "computeLaunches"): Promise<unknown> =>
  t.run((ctx) => ctx.db.query(table).withIndex("by_creation_time").unique());
/** What a workflow's `resource` is bound to. */
const bindingOf = async (t: Fixture, name: string, workflowName: string = workflow) =>
  Option.getOrThrow(
    Option.fromNullOr(
      await t.run((ctx) =>
        ctx.db
          .query("resourceBindings")
          .withIndex("by_workflow_resource", (q) => q.eq("workflow", workflowName).eq("resource", name))
          .unique(),
      ),
    ),
  );
const taskOf = (t: Fixture, task: string): Promise<unknown> => t.query(component.tasks.get, { task });

async function launch(t: Fixture, id: string) {
  return t.run((ctx) =>
    ctx.db.insert("computeLaunches", {
      worker: id,
      workflow,
      resource,
      holder: "workflow:computeMountCheck",
      connection: localConnection,
      state: "running",
      startedAt: Date.now(),
      deadline: Date.now() + 600_000,
    }),
  );
}

test("only a serialized run with a matching create receipt can remove temporary storage", async () => {
  const t = await fixture(false);
  await t.mutation(component.workflows.register, registration);
  const arm = makeFunctionReference<"mutation">("computeProof:arm");
  const allocated = makeFunctionReference<"mutation">("computeProof:allocated");
  const removing = makeFunctionReference<"mutation">("computeProof:removing");
  const name = "compute-check-temporary";
  const id = pool + "/" + name;
  const placementWorker = pool + "/prior";
  const request = { ...identity, ownership: "planned", placementWorker, binding: { ...plan.binding, instance: id } };
  await expect(t.mutation(begin, { ...request, binding: { ...request.binding, instance: pool + "/compute-check-42-1" } })).rejects.toThrow("Invalid temporary");
  await t.mutation(begin, request);
  await expect(t.mutation(arm, owner)).rejects.toThrow("mountless worker");
  await t.run((ctx) =>
    ctx.db.insert("computeLaunches", {
      worker: placementWorker,
      workflow: "computeCheck",
      resource: "machines",
      holder: "workflow:computeCheck",
      connection: localConnection,
      state: "ended",
      result: "succeeded",
      startedAt: 1,
      deadline: 100,
      endedAt: 2,
    }),
  );
  await t.mutation(arm, owner);
  await expect(t.mutation(arm, owner)).rejects.toThrow("already attempted");
  await expect(t.mutation(submit, submission)).rejects.toThrow("not active");
  await t.mutation(disable, owner);
  const removed = { shareId: createdShareId, status: "missing" };
  await expect(t.mutation(finish, { ...owner, removed })).rejects.toThrow("exact removal");
  expect(await onlyRow(t, "computeProofs")).toMatchObject({
    ownership: "ambiguous",
    filesystem: id,
    allocationAttempted: true,
    armedAt: expect.any(Number),
  });
  const creation = { status: "created", shareId: createdShareId, region: plan.region };
  for (const changed of [{ shareId: share }, { region: "ams3" }]) {
    await expect(t.mutation(allocated, { ...owner, creation: { ...creation, ...changed } })).rejects.toThrow("identity changed");
  }
  // The provider response was received but the acknowledgment of this mutation was lost.
  expect(await t.mutation(allocated, { ...owner, creation })).toBe(createdShareId);
  expect(await t.mutation(allocated, { ...owner, creation })).toBe(createdShareId);
  await expect(t.mutation(allocated, { ...owner, creation: { ...creation, shareId: reservedShareId } })).rejects.toThrow("identity changed");
  await expect(t.mutation(finish, { ...owner, removed })).rejects.toThrow("exact removal");
  await expect(t.mutation(removing, { ...owner, shareId: reservedShareId })).rejects.toThrow("exact removal identity");
  await t.mutation(removing, { ...owner, shareId: createdShareId });
  await expect(t.mutation(finish, { ...owner, removed: { ...removed, shareId: reservedShareId } })).rejects.toThrow("exact removal");
  await t.mutation(finish, { ...owner, removed });
  expect(await onlyRow(t, "computeProofs")).toMatchObject({
    ownership: "owned",
    creation,
    filesystem: id,
    providerName: "jive-" + pool + "-" + name,
    createdAt: expect.any(Number),
    removalRequestedAt: expect.any(Number),
    deletedAt: expect.any(Number),
    verified: false,
  });
  await t.mutation(begin, { ...request, fixture: other.fixture, job: other.job });
  await expect(t.mutation(arm, { fixture: other.fixture })).rejects.toThrow("already attempted");
  expect(t.lifecycle).toEqual([]);
});

test("a same-team sibling cannot replace the installed connection for the proof or its launch", async () => {
  // The first entry is deliberately the wrong sign-in. Both accounts have the same team ID.
  const t = await fixture(false, ["sibling", localConnection]);
  await t.mutation(component.workflows.register, registration);
  const sibling = "computeDigitalOcean:sibling";
  await expect(t.mutation(begin, { ...plan, binding: { ...plan.binding, connection: sibling } })).rejects.toThrow("Invalid proof identity");
  await t.mutation(begin, plan);
  const worker = await bindingOf(t, "machines");
  await t.run((ctx) => ctx.db.patch(worker._id, { connection: sibling }));
  await expect(t.mutation(submit, submission)).rejects.toThrow("declared worker pool");
  await t.run((ctx) => ctx.db.patch(worker._id, { connection }));
  const task = await t.mutation(submit, submission);
  expect(await onlyRow(t, "computeProofs")).toMatchObject({ task, connection, filesystem: share });
  expect(await bindingOf(t, "inputs")).toMatchObject({ connection, instance: share });
  await t.mutation(claim, { workflow });
  await t.finishAllScheduledFunctions(() => {});
  expect(await onlyRow(t, "computeLaunches")).toMatchObject({
    connection: localConnection,
    holder: "workflow:computeMountCheck",
    assignment: { mount: "computeDigitalOcean" },
    receipt: { organization: "jive-sh", pool },
  });
  expect(t.lifecycle).toHaveLength(1);
});

test("normal requests still launch without storage after a lost proof submission reply", async () => {
  const t = await fixture(false);
  const normal = platformOf("computeCheck");
  expect(manifest.jive.organization.resources.map(({ workflow, resource }) => [workflow, resource])).toEqual([
    ["computeCheck", "machines"],
    ["computeAlwaysCheck", "machines"],
    [workflow, "machines"],
    ["computeMirrorCheck", "machines"],
  ]);
  expect(manifest.jive.organization.namedResources.some((entry) => String(entry.resourceType) === "filesystem")).toBe(false);
  await t.mutation(component.workflows.register, registration);
  const receipt = await t.mutation(begin, plan);
  expect(await t.mutation(begin, plan)).toBe(receipt);
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof");
  const submitted = await t.mutation(submit, submission);
  expect(await t.mutation(submit, submission)).toBe(submitted);
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false, fixtureCleaned: false, placedWorker: NOTHING });
  expect(await t.mutation(disable, owner)).toEqual({ disabled: true, verified: false, fixtureCleaned: false, placedWorker: NOTHING });
  await expect(t.mutation(submit, submission)).rejects.toThrow("not active");
  await expect(t.mutation(finish, { ...owner, preserved: reservedShareId })).rejects.toThrow("reservation cleanup");
  await expect(t.mutation(begin, other)).rejects.toThrow("previous proof");
  await t.mutation(claim, { workflow });
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256))).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toMatchObject([
    { workflow: "computeCheck", resource: "machines", instance: pool },
    { workflow: "computeAlwaysCheck", resource: "machines", instance: pool },
    { workflow, resource: "machines", instance: pool },
    { workflow: "computeMirrorCheck", resource: "machines", instance: pool },
  ]);
  await t.mutation(normal.workflows.register, { ...registration, graph: computeCheck.graph });
  const request = { workflow: "computeCheck", event: "request", fields: {} };
  const task = await t.mutation(makeFunctionReference<"mutation">("workflows:createTask"), request);
  await t.mutation(claim, { workflow: "computeCheck" });
  await t.finishAllScheduledFunctions(() => {});
  const row = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").unique())));
  expect(Option.getOrThrow(Option.fromUndefinedOr(row.assignment)).machine.filesystems).toEqual([]);
  expect(t.lifecycle).toEqual(["createBound " + row.worker]);
  const signed = machine(t, row.worker);
  expect(await signed.mutation(take, { steps: [{ workflow: "computeCheck", step: "onMachine" }], leaseMs })).toMatchObject({ task: { id: task } });
});

test.each([{ outcome: "checked" }, { outcome: "partial seed" }, { outcome: "failed probe" }, { outcome: "failed cleanup" }])(
  "only the live pinned run can rendezvous before writing, verifying, or cleaning the fixture ($outcome)",
  async ({ outcome }) => {
    const grants = Array.empty<ReadonlyArray<string>>();
    const t = await fixture(false, [localConnection], grants);
    await t.mutation(component.workflows.register, registration);
    await t.mutation(begin, plan);
    const task = await t.mutation(submit, submission);

    async function start(step: string) {
      // One scheduler turn clears the previous machine before the next may reserve the slot.
      await t.mutation(claim, { workflow, refreshOnly: true });
      await t.finishAllScheduledFunctions(() => {});
      await t.mutation(claim, { workflow });
      await t.finishAllScheduledFunctions(() => {});
      // A provider can deliver the worker before the next observation transitions it to running.
      const row = Option.getOrThrow(
        Option.fromNullOr(
          await t.run((ctx) =>
            ctx.db
              .query("computeLaunches")
              .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", "starting"))
              .unique(),
          ),
        ),
      );
      const assignment = Option.getOrThrow(Option.fromUndefinedOr(row.assignment));
      const assignmentIdentity = Option.getOrThrow(Option.fromUndefinedOr(assignment.identity));
      if (Option.contains(Option.fromUndefinedOr(row.awaitingCreate), true)) throw new Error("The launch still waits for its machine");
      expect(assignment.machine.filesystems).toHaveLength(1);
      expect(assignment.machine.filesystems.filter((filesystem) => "immutableId" in filesystem)).toEqual([]);
      const signed = machine(t, row.worker);
      const taken: unknown = await signed.mutation(take, { steps: [{ workflow, step }], leaseMs });
      expect(taken).toMatchObject({ task: { id: task }, step });
      return { worker: row.worker, assignmentIdentity, signed, run: String(at(taken, "run")) };
    }

    const place = { resource: "machines", module: "workers", function: "getPlacement" };
    const seed = await start("seedInputs");
    await expect(seed.signed.mutation(complete, { workflow, run: seed.run, endState: "seeded" })).rejects.toThrow("placement receipt");
    await expect(
      t.action(resourceCall, {
        ...place,
        run: seed.run,
        sessionToken: "jive_org_compute.invalid",
      }),
    ).rejects.toThrow();
    await expect(seed.signed.action(resourceCall, { ...place, run: seed.run, args: { worker: pool + "/other" } })).resolves.toMatchObject({
      status: "refused",
    });
    const binding = await bindingOf(t, "inputs");
    const replacement = { instance: share, immutableId: createdShareId };
    const trusted = { instance: share, immutableId: reservedShareId };
    const callsBeforeRebind = t.lifecycle.length;
    await t.run((ctx) => ctx.db.patch(binding._id, replacement));
    await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow("pinned proof bindings");
    const proof = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computeProofs").withIndex("by_creation_time").unique())));
    await t.run((ctx) => ctx.db.patch(proof._id, { share: { ...submission.share, status: "found", ready: true, shareId: createdShareId } }));
    await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow("launch assignment no longer matches");
    expect(t.lifecycle).toHaveLength(callsBeforeRebind);
    await t.run(async (ctx) => {
      await ctx.db.patch(binding._id, trusted);
      await ctx.db.patch(proof._id, { share: { ...submission.share, status: "found", ready: true } });
    });
    expect(await seed.signed.action(resourceCall, { ...place, run: seed.run })).toEqual({ status: "verified" });
    const partial = outcome === "partial seed";
    await seed.signed.mutation(complete, { workflow, run: seed.run, endState: partial ? "partial" : "seeded" });
    await expect(seed.signed.action(resourceCall, { ...place, run: seed.run })).rejects.toThrow();

    if (outcome !== "checked") {
      const fail = makeFunctionReference<"mutation">("workers:fail");
      const maybeProbe = partial ? Option.none() : Option.some(await start("onMountedMachine"));
      if (Option.isSome(maybeProbe)) {
        const probe = maybeProbe.value;
        await probe.signed.action(resourceCall, { ...place, run: probe.run });
        await probe.signed.mutation(fail, { workflow, run: probe.run, error: "Unexpected contents" });
      }
      const cleaner = await start("cleanupInputs");
      const cleaned = { workflow, run: cleaner.run, endState: "cleanedAfterFailure" };
      await expect(cleaner.signed.mutation(complete, cleaned)).rejects.toThrow("placement receipt");
      await t.run((ctx) => ctx.db.patch(proof._id, { job: other.job }));
      await expect(cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).rejects.toThrow("pinned proof bindings");
      await t.run((ctx) => ctx.db.patch(proof._id, { job: plan.job }));
      expect(await cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).toEqual({ status: "verified" });
      await expect(cleaner.signed.mutation(complete, { ...cleaned, endState: "cleaned" })).rejects.toThrow("verdict");
      const fixtureCleaned = outcome !== "failed cleanup";
      if (fixtureCleaned) await cleaner.signed.mutation(complete, cleaned);
      else await cleaner.signed.mutation(fail, { workflow, run: cleaner.run, error: "Unknown fixture owner" });
      expect(await taskOf(t, task)).toMatchObject({ endedAs: "failed" });
      await t.mutation(claim, { workflow });
      await t.finishAllScheduledFunctions(() => {});
      expect(await t.mutation(disable, owner)).toEqual({
        disabled: true,
        verified: false,
        fixtureCleaned,
        placedWorker: Option.match(maybeProbe, { onNone: () => NOTHING, onSome: ({ worker }) => worker }),
      });
      const receipt = {
        ...owner,
        preserved: reservedShareId,
        ...Record.getSomes({ drained: Option.map(maybeProbe, ({ worker }) => ({ worker, machineRemovedAt: Date.now() })) }),
      };
      if (fixtureCleaned) await t.mutation(finish, receipt);
      else await expect(t.mutation(finish, receipt)).rejects.toThrow("reservation cleanup");
      expect(grants).toEqual([["run"], ["mount", "run"], ["run"]]);
      return;
    }

    const probe = await start("onMountedMachine");
    t.placement.available = false;
    await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("while live");
    t.placement.available = true;
    t.placement.region = "ams3";
    await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("exact share");
    t.placement.region = "nyc2";
    t.placement.vpcId = createdShareId;
    await expect(probe.signed.action(resourceCall, { ...place, run: probe.run })).rejects.toThrow("exact share");
    t.placement.vpcId = vpcId;
    await expect(probe.signed.mutation(complete, { workflow, run: probe.run, endState: "checked" })).rejects.toThrow("placement receipt");
    expect(await probe.signed.action(resourceCall, { ...place, run: probe.run })).toEqual({ status: "verified" });
    const report = JSON.stringify({
      worker: probe.worker,
      mount: {
        input: `/mnt/compute-check/${owner.fixture}/known.txt`,
        contents: "jive-compute-check\n",
        write: "EROFS",
      },
    });
    const body = new Blob([report], { type: "application/json" });
    const file = { name: "machine.json", ref: await t.run((ctx) => ctx.storage.store(body)) };
    await probe.signed.mutation(makeFunctionReference<"mutation">("workers:recordFile"), { run: probe.run, ...file, size: body.size });
    await probe.signed.mutation(complete, {
      workflow,
      run: probe.run,
      endState: "checked",
      fields: { ...owner, requestedBy: plan.job, machine: probe.worker },
      files: [file],
      note: "Known bytes, refused write (EROFS)",
    });

    const cleaner = await start("cleanupInputs");
    expect(await cleaner.signed.action(resourceCall, { ...place, run: cleaner.run })).toEqual({ status: "verified" });
    await cleaner.signed.mutation(complete, { workflow, run: cleaner.run, endState: "cleaned" });
    await t.mutation(claim, { workflow });
    await t.finishAllScheduledFunctions(() => {});
    expect(await t.mutation(disable, owner)).toEqual({
      disabled: true,
      verified: true,
      fixtureCleaned: true,
      placedWorker: probe.worker,
    });
    const drained = { worker: probe.worker, machineRemovedAt: Date.now() };
    await expect(t.mutation(finish, { ...owner, preserved: reservedShareId })).rejects.toThrow("worker cleanup");
    await t.mutation(finish, { ...owner, preserved: reservedShareId, drained });
    expect(await onlyRow(t, "computeProofs")).toMatchObject({
      task,
      verified: true,
      report: file.ref,
      fixtureCleanedAt: expect.any(Number),
      workerRemovedAt: drained.machineRemovedAt,
      placement: { run: probe.run, worker: probe.worker, assignmentIdentity: probe.assignmentIdentity, shareId: reservedShareId, vpcId },
    });
    expect(at(await taskOf(t, task), "files")).toContainEqual(file);
    expect(await t.run(async (ctx) => Option.getOrThrow(Option.fromNullOr(await ctx.storage.get(file.ref))).text())).toBe(report);
    expect(grants).toEqual([["run"], ["mount", "run"], ["run"]]);
  },
);

test("a pre-session worker cannot authenticate and occupies its slot until removal", async () => {
  const t = await fixture();
  const id = "jive-compute-test/legacy";
  const device = `compute:${id}`;
  const sessionToken = "jive_org_compute.invalid";
  const row = await launch(t, id);
  const graph = computeMountCheck.graph;
  const old: WorkflowGraph = {
    name: workflow,
    events: graph.events,
    endStates: ["checked"],
    budgets: graph.budgets,
    steps: [{ id: "onMountedMachine", kind: "code", endStates: ["checked"] }],
    lines: [
      { id: "event.request>step.onMountedMachine", from: { event: "request" }, to: { step: "onMountedMachine" } },
      { id: "step.onMountedMachine.checked>end.checked", from: { step: "onMountedMachine", endState: "checked" }, to: { end: "checked" } },
    ],
  };
  await t.mutation(component.workflows.register, { graph: old });
  const task = await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } });
  const { run } = Option.getOrThrow(Option.fromNullOr(await t.mutation(component.worker.take, { worker: device, steps, leaseMs })));
  await t.run((ctx) => ctx.db.insert("workerRuns", { run, task, device, workflow, step: "onMountedMachine", takenAt: Date.now() }));
  await t.mutation(component.workflows.register, registration);
  const demand = () =>
    t.run(async (ctx) => {
      const { state } = Option.getOrThrow(Option.fromNullOr(await ctx.db.get(row)));
      const live = state === "ended" ? [] : [{ worker: id, resource }];
      return ctx.runMutation(component.worker.machineDemand, { workflow, live, available });
    });
  expect(await demand()).toMatchObject({ start: [], drain: [] });
  expect(await t.mutation(claim, { workflow })).toMatchObject({ started: [], refreshed: 0 });
  // A pre-session launch has no receipt. It cannot authenticate or take new work.
  await expect(
    t.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), {
      workflow,
      run,
      leaseMs,
      sessionToken,
    }),
  ).rejects.toThrow("WorkerRefused");
  await t.mutation(component.worker.complete, {
    workflow,
    run,
    endState: "checked",
  });
  const transitioned = await taskOf(t, task);
  expect(at(transitioned, "stepRuns")).toMatchObject([{ step: "onMountedMachine", worker: device, status: "ended", endState: "checked" }]);
  expect(transitioned).not.toHaveProperty("endedAs");
  expect(at(transitioned, "places")).toMatchObject([{ place: "line:step.onMountedMachine.checked>step.cleanupInputs" }]);
  const cleanup = [{ workflow, step: "cleanupInputs" }];
  await expect(
    t.mutation(take, {
      steps: cleanup,
      leaseMs,
      worker: "spoof",
      sessionToken,
    }),
  ).rejects.toThrow("WorkerRefused");
  expect(await demand()).toMatchObject({ start: [], drain: [id] });
  expect(await t.mutation(claim, { workflow })).toMatchObject({ started: [], refreshed: 0 });
  expect(t.lifecycle).toEqual([]);
  await t.run((ctx) => ctx.db.patch(row, { state: "ended", endedAt: Date.now() }));
  await expect(t.mutation(take, { sessionToken, steps: cleanup, leaseMs })).rejects.toThrow();
  expect(await demand()).toMatchObject({ start: ["cleanupInputs"], drain: [] });
  // The synthetic old task has no proof owner. Fail its pending cleanup without touching a filesystem.
  const pending = Option.getOrThrow(Option.fromNullOr(await t.mutation(component.worker.take, { worker: "synthetic", steps: cleanup, leaseMs })));
  expect(pending.task.id).toBe(task);
  await t.mutation(component.worker.fail, { run: pending.run, error: "No proof owner" });
  expect(await taskOf(t, task)).toMatchObject({ endedAs: "failed" });
  await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: other.fixture, requestedBy: other.job } });
  await expect(
    t.mutation(take, {
      sessionToken,
      steps: [{ workflow, step: "seedInputs" }],
      leaseMs,
    }),
  ).rejects.toThrow();
  expect(await demand()).toMatchObject({ start: ["seedInputs"], drain: [] });
  await t.mutation(claim, { workflow });
  await t.finishAllScheduledFunctions(() => {});
  expect(t.lifecycle).toEqual([expect.stringMatching(new RegExp("^createBound " + pool + "/"))]);
});

test("the normal workflow cannot start during preparation or substitute another connection", async () => {
  const t = await fixture(false);
  const normal = platformOf("computeCheck");
  await t.mutation(normal.workflows.register, { ...registration, graph: computeCheck.graph });
  await t.mutation(normal.tasks.create, { workflow: "computeCheck", event: "request", fields: {} });
  const state = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computePreparation").withIndex("by_creation_time").unique())));
  await t.run((ctx) => ctx.db.patch(state._id, { active: false }));
  await expect(t.mutation(claim, { workflow: "computeCheck" })).rejects.toThrow("not active");
  const binding = await bindingOf(t, "machines", "computeCheck");
  await t.run(async (ctx) => {
    await ctx.db.patch(state._id, { active: true });
    await ctx.db.patch(binding._id, { connection: "computeDigitalOcean:missing" });
  });
  await t.mutation(claim, { workflow: "computeCheck" });
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256))).toEqual([]);
});

test("the trusted launch row prevents a writable worker from directly taking the read-only step", async () => {
  const t = await fixture();
  await t.mutation(component.workflows.register, registration);
  const task = await t.mutation(component.tasks.create, { workflow, event: "request", fields: { fixture: "proof-0123456789abcdef0123456789abcdef" } });
  await t.mutation(claim, { workflow });
  await t.finishAllScheduledFunctions(() => {});
  const row = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").unique())));
  const assignment = Option.getOrThrow(Option.fromUndefinedOr(row.assignment));
  const { worker } = row;
  expect(assignment.machine.filesystems).toMatchObject([{ filesystem: share, path: "/mnt/compute-check" }]);
  expect({ ...assignment }).toMatchObject({ identity: expect.any(String) });
  const writable = {
    ...assignment,
    machine: { ...assignment.machine, filesystems: assignment.machine.filesystems.map((mount) => ({ ...mount, readOnly: false })) },
  };
  const signed = machine(t, worker);
  const offer = { worker: "compute:jive-compute-test/another", steps, leaseMs };
  await t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - 1 }));
  await expect(signed.mutation(take, offer)).rejects.toThrow();
  await t.run((ctx) => ctx.db.patch(row._id, { deadline: row.deadline, step: "fill", assignment: writable }));
  expect(await signed.mutation(take, offer)).toBeNull();
  await t.run((ctx) => ctx.db.patch(row._id, { step: "onMountedMachine" }));
  expect(await signed.mutation(take, offer)).toBeNull();
  await t.run((ctx) => ctx.db.patch(row._id, { assignment }));
  const binding = await bindingOf(t, "inputs");
  await t.run((ctx) => ctx.db.patch(row._id, { step: "seedInputs" }));
  const seedOffer = { ...offer, steps: [{ workflow, step: "seedInputs" }] };
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: pool + "/changed" }));
  expect(await signed.mutation(take, seedOffer)).toBeNull();
  await t.run((ctx) => ctx.db.patch(binding._id, { instance: share }));
  expect(await signed.mutation(take, seedOffer)).toMatchObject({ task: { id: task }, step: "seedInputs" });
});

// Exercise the real installation. Simulate the sibling connector only, without a cloud account or credentials.
test("the installed launcher migrates the stored owner before activation and fails closed on a mixed grant set", async () => {
  const t = defineTestApp({ schema }).defineModules({ computeLauncher }).createTest();
  const organization = "jive-sh";
  const mount = "computeDigitalOcean";
  const owner = "account:fixture";
  let mixed = true;
  let migrated = false;
  const address = { organization: v.string(), connection: v.string() };
  t.registerComponent(mount, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => [{ connection: "test" }] }),
      exportSealed: queryGeneric({
        args: address,
        handler: () => ({
          organization: owner,
          system: "digitalocean",
          uses: [{ organization }],
        }),
      }),
      migrateFilesystems: mutationGeneric({
        args: address,
        handler: (_, args) => {
          expect(args).toEqual({ organization: owner, connection: "test" });
          if (mixed) throw new Error("mixed grants");
          if (migrated) return { grants: 0, resources: 0 };
          migrated = true;
          return { grants: 1, resources: 1 };
        },
      }),
    }),
  });
  const prepare = makeFunctionReference<"mutation">("computeLauncher:prepare");
  const active = (): Promise<unknown> => t.run((ctx) => ctx.db.query("computePreparation").withIndex("by_creation_time").unique());
  const binding = await t.run((ctx) =>
    ctx.db.insert("resourceBindings", {
      workflow,
      resource: "inputs",
      provider: "compute",
      type: "volume",
      connection: mount + ":test",
      instance: "jive-compute-test/compute-check-inputs",
    }),
  );
  const stored = (): Promise<unknown> => t.run((ctx) => ctx.db.get(binding));
  await expect(t.mutation(prepare, { organization })).rejects.toThrow("mixed grants");
  expect(await active()).toBeNull();
  expect(await stored()).toMatchObject({ type: "volume" });
  mixed = false;
  expect(await t.mutation(prepare, { organization })).toEqual({ grants: 1, resources: 1 });
  expect(await t.mutation(prepare, { organization })).toEqual({ grants: 0, resources: 0 });
  expect(await active()).toMatchObject({ organization, mount, active: false, workerScopedPool: pool });
  await expect(
    t.mutation(prepare, {
      organization,
      provision: [
        {
          connection: mount + ":test",
          instance: "foreign/inputs",
        },
      ],
    }),
  ).rejects.toThrow("outside");
  expect(await stored()).toMatchObject({
    type: "filesystem",
    connection: mount + ":test",
    instance: "jive-compute-test/compute-check-inputs",
  });
  const scheduled = () =>
    t.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256);
      return jobs.filter((job) => job.name === "computeLauncher:wake" && job.state.kind === "pending");
    });
  expect(await scheduled()).toEqual([]);
  await t.mutation(prepare, { organization, activate: true });
  await t.mutation(prepare, { organization, activate: true });
  expect(await active()).toMatchObject({ active: true });
  const pending = await scheduled();
  expect(pending).toHaveLength(1);
  const wake = Option.getOrThrow(Array.head(pending));
  expect(await t.run((ctx) => ctx.db.query("computeSchedules").withIndex("by_creation_time").take(256))).toMatchObject([
    {
      module: "computeLauncher",
      job: wake._id,
    },
  ]);
  await t.mutation(makeFunctionReference<"mutation">("computeLauncher:wake"), { generation: "stale" });
  expect(await scheduled()).toEqual(pending);
  await t.run((ctx) => ctx.scheduler.cancel(wake._id));
  expect(await t.run((ctx) => ctx.db.query("computeMigrations").withIndex("by_creation_time").take(256))).toMatchObject([
    { grants: 1, resources: 1 },
    { grants: 0, resources: 0 },
  ]);
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256))).toEqual([]);
});
