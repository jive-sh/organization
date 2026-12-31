import { expect, test } from "bun:test";
import { defineTestApp } from "convex-test";
import { defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Array, Option } from "effect";
import { computeLauncherTables } from "jive-abstract-organization/app/index.js";
import * as computeLauncher from "../dist/convex/computeLauncher";
import { platformOf } from "../dist/convex/platform";
import schema from "../dist/convex/schema";
import { claim, fixture, leaseMs, machine, pool, registration, take, withComputeSessions, type Fixture } from "./compute-fixture";

/**
 * The launcher jive-abstract-organization generates, as the compute check uses it: it starts a machine for a waiting task,
 * removes it once its launch ends, starts nothing while a deploy holds starts, and is switched on by the deploy.
 */

withComputeSessions();

const createTask = makeFunctionReference<"mutation">("workflows:createTask");
const launches = (t: Fixture): Promise<ReadonlyArray<unknown>> => t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256));

test("the schema keeps the launcher's tables as @jive-sh/workflow-platform defines them, so the live launches and schedules stay valid", () => {
  for (const table of ["computeLaunches", "computeSchedules", "computePreparation"] as const)
    expect(schema.tables[table]).toEqual(computeLauncherTables[table]);
});

test("a computeCheck task starts a machine with no filesystem, the machine takes it, and is removed once its launch ends", async () => {
  const t = await fixture();
  await t.mutation(platformOf("computeCheck").workflows.register, registration);
  const task = await t.mutation(createTask, { workflow: "computeCheck", event: "request", fields: {} });
  await t.mutation(claim, { workflow: "computeCheck" });
  await t.finishAllScheduledFunctions(() => {});
  const row = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").unique())));
  expect(row).toMatchObject({ workflow: "computeCheck", resource: "machines", holder: "workflow:computeCheck" });
  expect(row.worker.startsWith(pool + "/")).toBe(true);
  expect(Option.getOrThrow(Option.fromUndefinedOr(row.assignment)).machine.filesystems).toEqual([]);
  expect(t.lifecycle).toEqual(["createBound " + row.worker]);
  expect(await machine(t, row.worker).mutation(take, { steps: [{ workflow: "computeCheck", step: "onMachine" }], leaseMs })).toMatchObject({
    task: { id: task },
  });
  // Past its deadline, the next turn drains the machine, and the connector removes it.
  await t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - 1 }));
  await t.mutation(claim, { workflow: "computeCheck" });
  await t.finishAllScheduledFunctions(() => {});
  expect(t.lifecycle).toContain("removeBound " + row.worker);
  expect(Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.get(row._id))))).toMatchObject({ state: "ended" });
});

test("computeCheck starts no machine while a deploy holds starts, or on a connection the organization doesn't have", async () => {
  const t = await fixture();
  const platform = platformOf("computeCheck");
  await t.mutation(platform.workflows.register, registration);
  await t.mutation(platform.tasks.create, { workflow: "computeCheck", event: "request", fields: {} });
  const state = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computePreparation").withIndex("by_creation_time").unique())));
  await t.run((ctx) => ctx.db.patch(state._id, { active: false }));
  await expect(t.mutation(claim, { workflow: "computeCheck" })).rejects.toThrow("not active");
  const binding = Option.getOrThrow(
    Option.fromNullOr(
      await t.run((ctx) =>
        ctx.db
          .query("resourceBindings")
          .withIndex("by_workflow_resource", (q) => q.eq("workflow", "computeCheck").eq("resource", "machines"))
          .unique(),
      ),
    ),
  );
  await t.run(async (ctx) => {
    await ctx.db.patch(state._id, { active: true });
    await ctx.db.patch(binding._id, { connection: "computeDigitalOcean:missing" });
  });
  await t.mutation(claim, { workflow: "computeCheck" });
  expect(await launches(t)).toEqual([]);
});

// Exercise the generated launcher. Simulate the connector only, without a cloud account or credentials.
test("the launcher's prepare migrates the stored owner before activation, fails closed on a mixed grant set, and activation schedules the wake", async () => {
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
      workflow: "computeCheck",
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
  await expect(t.mutation(prepare, { organization, provision: [{ connection: mount + ":test", instance: "foreign/inputs" }] })).rejects.toThrow("outside");
  expect(await stored()).toMatchObject({ type: "filesystem", connection: mount + ":test", instance: "jive-compute-test/compute-check-inputs" });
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
    { module: "computeLauncher", job: wake._id },
  ]);
  await t.mutation(makeFunctionReference<"mutation">("computeLauncher:wake"), { generation: "stale" });
  expect(await scheduled()).toEqual(pending);
  await t.run((ctx) => ctx.scheduler.cancel(wake._id));
  expect(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256))).toEqual([]);
});
