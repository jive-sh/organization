import { afterEach, expect, jest, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Array, Option, Schema } from "effect";
import * as computeAlwaysCheck from "../dist/convex/computeAlwaysCheck";
import { platformOf } from "../dist/convex/platform";
import { claim, pool, unbound, withComputeSessions, type Fixture } from "./compute-fixture";

/**
 * The always check's machine is kept by `keepWarm: { kind: "always" }`, so it would run around the clock. Its CPU budget
 * of 0 keeps it from starting, through a deploy's registrations, until the deploy job's lease raises the budget; the lease
 * sets it back to 0 when the job ends it, and on its own 45 minutes later when nothing else runs.
 */

withComputeSessions();

const workflow = "computeAlwaysCheck";
const platform = platformOf(workflow);
const registerOne = makeFunctionReference<"mutation">("workflows:registerOne");
const setBudgets = makeFunctionReference<"mutation">("workflows:setBudgets");
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
const OFF = { agents: 0, cpu: 0 };
const ON = { agents: 0, cpu: 1 };
const LEASE_MS = 45 * 60_000;

type Begun = { status: "begun"; lease: string; expiresAt: number } | { status: "refused"; reason: string };
const begin = makeFunctionReference<"mutation", { requestedBy: string }, Begun>("computeAlwaysCheck:begin");
// Each answers a lease as the module views it: each test reads only what it checks.
const end = makeFunctionReference<"mutation", { lease: string; endedAs: "checked" | "failed" }, unknown>("computeAlwaysCheck:end");
const expire = makeFunctionReference<"mutation", { lease: string }, unknown>("computeAlwaysCheck:expire");
const leaseOf = makeFunctionReference<"query", { lease: string }, unknown>("computeAlwaysCheck:lease");
const leaseOfRequest = makeFunctionReference<"query", { requestedBy: string }, unknown>("computeAlwaysCheck:leaseOfRequest");
const Ended = Schema.Struct({ endedAt: Schema.Number });

afterEach(() => {
  jest.useRealTimers();
});

/** Registers the always check as each deploy does, through the organization's `registerOne`. */
const register = (t: Fixture) => t.mutation(registerOne, { workflow, hooks });
const budgetsOf = async (t: Fixture) => Option.getOrThrow(Option.fromNullOr(await t.query(platform.workflows.get, { workflow }))).budgets;
/** One turn of the launcher for the always check, run to the end of everything it scheduled. */
const turn = async (t: Fixture) => {
  await t.mutation(claim, { workflow });
  await t.finishAllScheduledFunctions(() => {});
};
const launchesOf = async (t: Fixture) => {
  const rows = await t.run((ctx) =>
    ctx.db
      .query("computeLaunches")
      .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow))
      .take(64),
  );
  return rows.map((row) => row.worker);
};
const leasesOf = (t: Fixture) => t.run((ctx) => ctx.db.query("computeAlwaysLeases").withIndex("by_creation_time").take(64));
const startsOf = (t: Fixture) => t.lifecycle.filter((entry) => entry.startsWith("createBound "));
const begun = async (t: Fixture, requestedBy: string) => {
  const answer = await t.mutation(begin, { requestedBy });
  if (answer.status !== "begun") throw new Error(`the lease was refused: ${answer.reason}`);
  return answer;
};
/** A fixture with the always check registered once, as the first deploy that installs it does. */
const registered = async () => {
  const t = await unbound();
  await register(t);
  return t;
};

test("a first registration of the always check takes a CPU budget of 0 and starts no machine, over launcher turns and a second registration", async () => {
  const t = await registered();
  expect(await budgetsOf(t)).toEqual(OFF);
  for (let turns = 0; turns < 3; turns++) await turn(t);
  expect(await launchesOf(t)).toEqual([]);
  // A later deploy registers it again: the budget it keeps is still 0, and still no machine starts.
  await register(t);
  expect(await budgetsOf(t)).toEqual(OFF);
  for (let turns = 0; turns < 3; turns++) await turn(t);
  expect(await launchesOf(t)).toEqual([]);
  expect(startsOf(t)).toEqual([]);
});

test("the same turns start a machine with no task waiting once the budget is 1, so the test above would see one", async () => {
  const t = await registered();
  await t.mutation(setBudgets, { workflow, budgets: ON });
  await turn(t);
  const launches = await launchesOf(t);
  expect(launches).toHaveLength(1);
  const first = Option.getOrThrow(Array.head(launches));
  expect(first).toStartWith(pool + "/");
  expect(startsOf(t)).toEqual([`createBound ${first}`]);
  // A registration keeps the budget an organization set since the first one.
  await register(t);
  expect(await budgetsOf(t)).toEqual(ON);
});

test("a lease raises the budget to 1 and schedules its own expiry in one transaction, and its end sets it back to 0 and cancels that expiry", async () => {
  const t = await registered();
  const { lease, expiresAt } = await begun(t, "100-1");
  expect(await budgetsOf(t)).toEqual(ON);
  const row = Option.getOrThrow(Array.head(await leasesOf(t)));
  expect(expiresAt - row.startedAt).toBe(LEASE_MS);
  const expiry = Option.getOrThrow(Option.fromUndefinedOr(row.expiry));
  const scheduled = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.system.get(expiry))));
  expect(scheduled).toMatchObject({ args: [{ lease }], scheduledTime: expiresAt, state: { kind: "pending" } });
  expect(await t.mutation(end, { lease, endedAs: "checked" })).toMatchObject({ lease, active: false, endedAs: "checked" });
  expect(await budgetsOf(t)).toEqual(OFF);
  const canceled = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.system.get(expiry))));
  expect(canceled).toMatchObject({ state: { kind: "canceled" } });
});

test("a job whose reply to begin was lost finds its own lease, and no other job's", async () => {
  const t = await registered();
  expect(await t.query(leaseOfRequest, { requestedBy: "100-1" })).toEqual({ status: "none" });
  const { lease } = await begun(t, "100-1");
  expect(await t.query(leaseOfRequest, { requestedBy: "100-1" })).toMatchObject({ lease, active: true });
  expect(await t.query(leaseOfRequest, { requestedBy: "101-1" })).toEqual({ status: "none" });
});

test("a second lease is refused while one is active, and allowed once it has ended", async () => {
  const t = await registered();
  const { lease } = await begun(t, "100-1");
  expect(await t.mutation(begin, { requestedBy: "101-1" })).toEqual({ status: "refused", reason: "another lease of the always check is active" });
  await t.mutation(end, { lease, endedAs: "failed" });
  expect(await t.mutation(begin, { requestedBy: "101-1" })).toMatchObject({ status: "begun" });
});

test("an earlier lease's expire and end leave a later lease and its budget as they are", async () => {
  const t = await registered();
  const earlier = await begun(t, "100-1");
  await t.mutation(end, { lease: earlier.lease, endedAs: "checked" });
  const later = await begun(t, "101-1");
  expect(await t.mutation(expire, { lease: earlier.lease })).toMatchObject({ lease: earlier.lease, active: false, endedAs: "checked" });
  expect(await t.mutation(end, { lease: earlier.lease, endedAs: "failed" })).toMatchObject({ lease: earlier.lease, endedAs: "checked" });
  expect(await t.query(leaseOf, { lease: later.lease })).toMatchObject({ active: true });
  expect(await budgetsOf(t)).toEqual(ON);
});

test("ending a lease again changes nothing, and leaves a budget an owner raised since", async () => {
  const t = await registered();
  const { lease } = await begun(t, "100-1");
  const ended = await t.mutation(end, { lease, endedAs: "failed" });
  expect(await t.mutation(end, { lease, endedAs: "failed" })).toEqual(ended);
  expect(await budgetsOf(t)).toEqual(OFF);
  await t.mutation(setBudgets, { workflow, budgets: ON });
  expect(await t.mutation(end, { lease, endedAs: "checked" })).toEqual(ended);
  expect(await t.mutation(expire, { lease })).toEqual(ended);
  expect(await budgetsOf(t)).toEqual(ON);
});

test("a lease is refused while an owner keeps the budget above 0, and the budget stays theirs", async () => {
  const t = await registered();
  await t.mutation(setBudgets, { workflow, budgets: ON });
  expect(await t.mutation(begin, { requestedBy: "100-1" })).toMatchObject({ status: "refused" });
  expect(await budgetsOf(t)).toEqual(ON);
  expect(await leasesOf(t)).toEqual([]);
});

test("a lease is refused while any machine of the pool is starting or running", async () => {
  const t = await registered();
  await t.mutation(setBudgets, { workflow, budgets: ON });
  await turn(t);
  await t.mutation(setBudgets, { workflow, budgets: OFF });
  expect(await launchesOf(t)).toHaveLength(1);
  expect(await t.mutation(begin, { requestedBy: "100-1" })).toEqual({ status: "refused", reason: `a machine of ${pool} is starting or running` });
  expect(await budgetsOf(t)).toEqual(OFF);
});

test("a lease's own expiry sets the budget back to 0 when nothing else ever runs again", async () => {
  const t = await registered();
  jest.useFakeTimers();
  const { lease, expiresAt } = await begun(t, "100-1");
  expect(await budgetsOf(t)).toEqual(ON);
  // No end, no launcher turn and no deploy: only the scheduler, with the clock moved past the lease.
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  expect(await budgetsOf(t)).toEqual(OFF);
  const ended = await t.query(leaseOf, { lease });
  expect(ended).toMatchObject({ active: false, endedAs: "expired" });
  expect(Schema.decodeUnknownSync(Ended)(ended).endedAt).toBeGreaterThanOrEqual(expiresAt);
});

test("every function of the lease is internal, so only the deployment's key reaches it", () => {
  const functions = Object.values(computeAlwaysCheck);
  expect(functions).toHaveLength(5);
  for (const one of functions) {
    expect(one.isInternal).toBe(true);
    expect("isPublic" in one).toBe(false);
  }
});
