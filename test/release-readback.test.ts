import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference, internalMutationGeneric } from "convex/server";
import * as computeLauncher from "../dist/convex/computeLauncher";
import schema from "../dist/convex/schema";

/** What the deploy's readback says of the compute launcher, which decides whether a release is taken as active. */

const readback = makeFunctionReference<"query">("computeLauncher:releaseReadback");
const wake = makeFunctionReference<"mutation", { generation: string }>("computeLauncher:wake");
const other = makeFunctionReference<"mutation", { generation: string }>("elsewhere:wake");
const NOTHING = {
  active: false,
  scheduled: false,
  preparations: 0,
  migratedGrants: 0,
  migratedSelections: 0,
  legacyBindings: 0,
  workerBindings: 0,
  filesystemBindings: 0,
};
const fixture = () =>
  convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeLauncher.ts": async () => computeLauncher,
    "./app/elsewhere.ts": async () => ({ wake: internalMutationGeneric({ handler: async () => {} }) }),
  });
const preparation = { organization: "jive-sh", mount: "computeDigitalOcean", active: true, workerScopedPool: "jive-compute-test" };
const HOUR = 3_600_000;

test("nothing is active, scheduled or bound before the first preparation", async () => {
  expect(await fixture().query(readback, {})).toEqual(NOTHING);
});

test.each([
  { name: "this organization's active one", changed: {}, active: true },
  { name: "one that isn't active yet", changed: { active: false }, active: false },
  { name: "another organization's", changed: { organization: "acme" }, active: false },
  { name: "one on another mount", changed: { mount: "compute" }, active: false },
  { name: "one for another pool", changed: { workerScopedPool: "other" }, active: false },
])("a preparation counts as active: $name", async ({ changed, active }) => {
  const t = fixture();
  await t.run((ctx) => ctx.db.insert("computePreparation", { ...preparation, ...changed }));
  expect(await t.query(readback, {})).toEqual({ ...NOTHING, active });
});

test("a wake counts while it waits, and only the launcher's own", async () => {
  const t = fixture();
  await t.run(async (ctx) => {
    const job = await ctx.scheduler.runAfter(HOUR, wake, { generation: "one" });
    await ctx.db.insert("computeSchedules", { module: "computeLauncher", job, generation: "one" });
  });
  expect(await t.query(readback, {})).toEqual({ ...NOTHING, scheduled: true });
  const schedule = await t.run((ctx) => ctx.db.query("computeSchedules").withIndex("by_creation_time").take(256));
  for (const { _id, job } of schedule) {
    await t.run((ctx) => ctx.scheduler.cancel(job));
    expect(await t.query(readback, {})).toEqual(NOTHING);
    await t.run(async (ctx) => ctx.db.patch(_id, { job: await ctx.scheduler.runAfter(HOUR, other, { generation: "one" }) }));
    expect(await t.query(readback, {})).toEqual(NOTHING);
    await t.run((ctx) => ctx.db.patch(_id, { module: "another" }));
    expect(await t.query(readback, {})).toEqual(NOTHING);
  }
  expect(schedule).toHaveLength(1);
});

test("migrations are summed and bindings counted by what they are", async () => {
  const t = fixture();
  const pool = {
    workflow: "computeCheck",
    resource: "machines",
    provider: "compute",
    type: "worker",
    connection: "computeDigitalOcean:one",
    instance: "jive-compute-test",
  };
  await t.run(async (ctx) => {
    await ctx.db.insert("computeMigrations", { grants: 2, resources: 1 });
    await ctx.db.insert("computeMigrations", { grants: 0, resources: 3 });
    for (const binding of [
      pool,
      { ...pool, instance: "other" },
      { ...pool, provider: "elsewhere" },
      { ...pool, resource: "others" },
      { ...pool, type: "filesystem", provider: "elsewhere" },
      { ...pool, type: "other" },
      { ...pool, workflow: "computeMountCheck" },
      { ...pool, resource: "inputs", type: "filesystem", instance: "jive-compute-test/a" },
      { ...pool, resource: "old", type: "volume", instance: "jive-compute-test/b" },
      { ...pool, resource: "old", type: "volume", workflow: "computeMountCheck", connection: "another:one", instance: "jive-compute-test/c" },
    ])
      await ctx.db.insert("resourceBindings", binding);
  });
  expect(await t.query(readback, {})).toEqual({
    ...NOTHING,
    preparations: 2,
    migratedGrants: 2,
    migratedSelections: 4,
    legacyBindings: 1,
    workerBindings: 1,
    filesystemBindings: 1,
  });
});
