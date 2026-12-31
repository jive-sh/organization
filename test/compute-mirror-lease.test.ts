import { afterEach, expect, jest, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import * as computeMirrorCheck from "../dist/convex/computeMirrorCheck";
import { platformOf } from "../dist/convex/platform";
import { createdShareId, githubConnection, mirrorShare, SOURCE, unbound, withComputeSessions, type Fixture } from "./compute-fixture";

/**
 * The git mirror proof's lease (computeMirrorCheck.ts). The proof needs a share, which costs money while it exists, so
 * whatever becomes of the deploy job that began a lease, the organization's server lowers the budget, unbinds the share
 * and `source`, and removes the share by itself: the lease's own `expire` runs 45 minutes after `begin`, with no job, no
 * launcher turn and no deploy.
 */

withComputeSessions();

const workflow = "computeMirrorCheck";
const platform = platformOf(workflow);
const registerOne = makeFunctionReference<"mutation">("workflows:registerOne");
const setBudgets = makeFunctionReference<"mutation">("workflows:setBudgets");
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
const OFF = { agents: 0, cpu: 0 };
const ON = { agents: 0, cpu: 2 };
const region = "nyc2";
const job = { requestedBy: "100-1", region, source: githubConnection };

type Begun = { status: "begun"; lease: string; expiresAt: number } | { status: "refused"; reason: string };
const begin = makeFunctionReference<"mutation", typeof job, Begun>("computeMirrorCheck:begin");
// Each answers a lease as the module views it: each test reads only what it checks.
const end = makeFunctionReference<"mutation", { lease: string; endedAs: "checked" | "failed" }, unknown>("computeMirrorCheck:end");
const leaseOf = makeFunctionReference<"query", { lease: string }, unknown>("computeMirrorCheck:lease");
const leaseOfRequest = makeFunctionReference<"query", { requestedBy: string }, unknown>("computeMirrorCheck:leaseOfRequest");
const reports = makeFunctionReference<"action", { task: string }, unknown>("computeMirrorCheck:reports");
const allocated = makeFunctionReference<"mutation", { lease: string; shareId: string }, unknown>("computeMirrorCheck:allocated");
const Ended = Schema.Struct({ endedAt: Schema.Number, expiresAt: Schema.Number });

afterEach(() => {
  jest.useRealTimers();
});

const register = (t: Fixture) => t.mutation(registerOne, { workflow, hooks });
const budgetsOf = async (t: Fixture) => Option.getOrThrow(Option.fromNullOr(await t.query(platform.workflows.get, { workflow }))).budgets;
/** What the mirror check's resources are bound to, other than its machines. */
const bindingsOf = async (t: Fixture) => {
  const rows = await t.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(64));
  return rows
    .filter((row) => row.workflow === workflow && row.resource !== "machines")
    .map((row) => ({
      resource: row.resource,
      connection: row.connection,
      instance: row.instance,
      immutableId: Option.getOrElse(Option.fromUndefinedOr(row.immutableId), () => "none"),
    }));
};
const registered = async () => {
  const t = await unbound();
  await register(t);
  return t;
};
const begun = async (t: Fixture) => {
  const answer = await t.mutation(begin, job);
  if (answer.status !== "begun") throw new Error(`the lease was refused: ${answer.reason}`);
  return answer;
};
/**
 * Moves the clock `ms` on in steps of `step`, running whatever falls due in each before the next, so that work runs in
 * the order of its times: a try runs before the next try it scheduled, as on a deployment.
 */
const advance = async (t: Fixture, ms: number, step = 5_000) => {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    jest.advanceTimersByTime(step);
    await t.finishInProgressScheduledFunctions();
  }
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const sourceBinding = { resource: "source", connection: `github:${githubConnection}`, instance: SOURCE };
const mirrorsBinding = { resource: "mirrors", connection: expect.stringMatching(/^computeDigitalOcean:/), instance: mirrorShare, immutableId: createdShareId };

test("a lease binds source, creates the one share, and binds it pinned and raises the budget only once DigitalOcean says it is ready", async () => {
  const t = await registered();
  t.shares.notReadyReads = 2;
  jest.useFakeTimers();
  await begun(t);
  expect(await bindingsOf(t)).toMatchObject([sourceBinding]);
  expect(t.shares.githubGrants).toEqual([[`read repository ${SOURCE}`]]);
  expect(await budgetsOf(t)).toEqual(OFF);
  // Created, then read while DigitalOcean says it isn't ready, 20 seconds apart: nothing is bound meanwhile.
  await advance(t, 25_000);
  expect(t.shares.calls.slice(0, 1)).toEqual([`createFresh ${region} 50`]);
  expect(t.shares.calls.length).toBeLessThan(4);
  expect(await bindingsOf(t)).toMatchObject([sourceBinding]);
  expect(await budgetsOf(t)).toEqual(OFF);
  // The third read finds it ready: it is bound and the budget raised, and nothing reads it again.
  await advance(t, 60_000);
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, ...Array.from({ length: 3 }, () => `getExact ${createdShareId}`)]);
  expect(await bindingsOf(t)).toMatchObject([sourceBinding, mirrorsBinding]);
  expect(await budgetsOf(t)).toEqual(ON);
});

test("a job that never ends its lease, cancelled or on a runner that died, leaves no share: the lease's own expiry lowers the budget, unbinds both and removes the share", async () => {
  const t = await registered();
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 15_000);
  expect(await bindingsOf(t)).toMatchObject([sourceBinding, mirrorsBinding]);
  expect(await budgetsOf(t)).toEqual(ON);
  // No end, no launcher turn and no deploy: only the organization's scheduler, with the clock moved past the lease.
  await advance(t, 46 * MINUTE);
  const ended = await t.query(leaseOf, { lease });
  expect(ended).toMatchObject({ active: false, endedAs: "expired", share: "removed", shareId: createdShareId, removalAttempts: 1 });
  const { endedAt, expiresAt } = Schema.decodeUnknownSync(Ended)(ended);
  expect(endedAt).toBeGreaterThanOrEqual(expiresAt);
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, `getExact ${createdShareId}`, `removeExact ${createdShareId}`, `getExact ${createdShareId}`]);
  expect(t.shares.live.size).toBe(0);
  expect(await bindingsOf(t)).toEqual([]);
  expect(t.shares.githubGrants.slice(-1)).toEqual([[]]);
  expect(await budgetsOf(t)).toEqual(OFF);
});

test("the job's end does the same at once, and cancels the expiry and the next try once the share is gone", async () => {
  const t = await registered();
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 15_000);
  expect(await budgetsOf(t)).toEqual(ON);
  expect(await t.mutation(end, { lease, endedAs: "checked" })).toMatchObject({ active: false, endedAs: "checked", share: "removing" });
  expect(await budgetsOf(t)).toEqual(OFF);
  expect(await bindingsOf(t)).toEqual([]);
  await advance(t, 10_000);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ endedAs: "checked", share: "removed", removalAttempts: 1 });
  expect(t.shares.live.size).toBe(0);
  // The expiry and the next try were cancelled: the lease's 45 minutes passing changes nothing more.
  await advance(t, 46 * MINUTE);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ endedAs: "checked", share: "removed", removalAttempts: 1 });
  expect(t.shares.calls.filter((call) => call.startsWith("removeExact"))).toHaveLength(1);
});

test("a removal by ID that throws, as a call that never answers does, is tried again a minute later", async () => {
  const t = await registered();
  t.shares.removalThrows = 1;
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 15_000);
  await t.mutation(end, { lease, endedAs: "failed" });
  await advance(t, 2 * MINUTE);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ share: "removed", removalAttempts: 2 });
  expect(t.shares.calls.filter((call) => call.startsWith("removeExact"))).toHaveLength(2);
  expect(t.shares.live.size).toBe(0);
});

test("a readiness check that throws is followed by the next one, so the share is still bound", async () => {
  const t = await registered();
  t.shares.readThrows = 1;
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 45_000);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ active: true, share: "ready" });
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, `getExact ${createdShareId}`, `getExact ${createdShareId}`]);
  expect(await bindingsOf(t)).toMatchObject([sourceBinding, mirrorsBinding]);
  expect(await budgetsOf(t)).toEqual(ON);
});

test("a creation DigitalOcean refuses, with nothing made, ends the lease as failed, finds no share of its name and records it removed", async () => {
  const t = await registered();
  t.shares.creation = "refused";
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 15_000);
  expect(await t.query(leaseOf, { lease })).toMatchObject({
    active: false,
    endedAs: "failed",
    share: "removed",
    reason: "DigitalOcean has no NFS in that region",
  });
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, `remove ${mirrorShare}`]);
  expect(await bindingsOf(t)).toEqual([]);
  expect(await budgetsOf(t)).toEqual(OFF);
  // Nothing is left, so the next lease may begin.
  expect(await t.mutation(begin, { ...job, requestedBy: "101-1" })).toMatchObject({ status: "begun" });
});

test("a share created whose ID was never kept, because the creation's action died, is taken as lost after 32 minutes, longer than an action runs, and removed by its name", async () => {
  const t = await registered();
  t.shares.creation = "lost";
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 31 * MINUTE, MINUTE);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ active: true, share: "creating" });
  await advance(t, 2 * MINUTE);
  const ended = await t.query(leaseOf, { lease });
  expect(ended).toMatchObject({
    active: false,
    endedAs: "failed",
    share: "removed",
    removalAttempts: 1,
    reason: "the share's creation never answered, so the share is removed by its name",
  });
  expect(ended).not.toHaveProperty("shareId");
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, `remove ${mirrorShare}`, `remove ${mirrorShare}`]);
  expect(t.shares.live.size).toBe(0);
  expect(await bindingsOf(t)).toEqual([]);
  expect(await budgetsOf(t)).toEqual(OFF);
  expect(await t.mutation(begin, { ...job, requestedBy: "101-1" })).toMatchObject({ status: "begun" });
});

test("a creation that answers with an ID after its share was taken as lost and found nowhere has that share removed by the ID", async () => {
  const t = await registered();
  t.shares.creation = "unanswered";
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 33 * MINUTE, MINUTE);
  await advance(t, MINUTE);
  // Taken as lost at 32 minutes: no share of its name exists yet, so it is recorded removed.
  expect(await t.query(leaseOf, { lease })).toMatchObject({ active: false, endedAs: "failed", share: "removed" });
  expect(t.shares.calls).toEqual([`createFresh ${region} 50`, `remove ${mirrorShare}`]);
  // Then DigitalOcean makes the share after all, and the creation's answer reaches the lease.
  t.shares.live.set(createdShareId, { region, reads: 0 });
  await t.mutation(allocated, { lease, shareId: createdShareId });
  expect(await t.query(leaseOf, { lease })).toMatchObject({
    share: "removing",
    shareId: createdShareId,
    reason: "the creation answered after its share was taken as lost, so the share is removed by its ID",
  });
  await advance(t, 15_000);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ share: "removed", shareId: createdShareId });
  expect(t.shares.calls.slice(2)).toEqual([`removeExact ${createdShareId}`, `getExact ${createdShareId}`]);
  expect(t.shares.live.size).toBe(0);
});

test("a removal DigitalOcean keeps refusing is tried each minute for 30 tries, then each hour, until the share is gone; begin says it is still running", async () => {
  const t = await registered();
  t.shares.removalRefusals = 40;
  jest.useFakeTimers();
  const { lease } = await begun(t);
  await advance(t, 15_000);
  await t.mutation(end, { lease, endedAs: "checked" });
  await advance(t, 5 * 60_000);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ share: "removing", reason: "DigitalOcean is busy" });
  const refusal = await t.mutation(begin, { ...job, requestedBy: "101-1" });
  expect(refusal).toMatchObject({ status: "refused" });
  expect(JSON.stringify(refusal)).toContain(`the organization is still removing ${mirrorShare} of lease ${lease} (removing, try `);
  // Each minute until the 30th try, then each hour: the clock moves in minutes once the tries are an hour apart.
  await advance(t, 30 * MINUTE);
  expect(await t.query(leaseOf, { lease })).toMatchObject({ share: "removing", removalAttempts: 30 });
  await advance(t, 12 * HOUR, MINUTE);
  const removed = await t.query(leaseOf, { lease });
  expect(removed).toMatchObject({ share: "removed", removalAttempts: 41 });
  const { endedAt, removedAt } = Schema.decodeUnknownSync(Schema.Struct({ endedAt: Schema.Number, removedAt: Schema.Number }))(removed);
  // 29 tries a minute apart, then 11 an hour apart.
  expect(removedAt - endedAt).toBeGreaterThanOrEqual(29 * 60_000 + 11 * 3_600_000);
  expect(t.shares.live.size).toBe(0);
});

test("begin refuses a region or a connection ID that isn't one, a second lease, and budgets an owner raised, binding nothing", async () => {
  const t = await registered();
  expect(await t.mutation(begin, { ...job, region: "nyc 2" })).toEqual({ status: "refused", reason: "nyc 2 isn't a DigitalOcean region" });
  expect(await t.mutation(begin, { ...job, source: "github:abc" })).toEqual({ status: "refused", reason: "source isn't a connection ID" });
  await t.mutation(setBudgets, { workflow, budgets: ON });
  expect(await t.mutation(begin, job)).toEqual({ status: "refused", reason: `${workflow}'s budgets aren't 0: an owner set them` });
  await t.mutation(setBudgets, { workflow, budgets: OFF });
  expect(await bindingsOf(t)).toEqual([]);
  jest.useFakeTimers();
  const { lease } = await begun(t);
  expect(await t.mutation(begin, { ...job, requestedBy: "101-1" })).toEqual({ status: "refused", reason: "another lease of the mirror check is active" });
  expect(await t.query(leaseOfRequest, { requestedBy: "100-1" })).toMatchObject({ lease, active: true });
  expect(await t.query(leaseOfRequest, { requestedBy: "101-1" })).toEqual({ status: "none" });
});

test("the run's reports read each step's mirror.json of one task, oldest first, with only the fields the run prints", async () => {
  const t = await registered();
  const fetched = { worker: "jive-compute-test/a", repo: SOURCE, branch: "main", commit: "c1", enteredAt: 5, mirrorPackKib: 900, freshCloneMs: 4000 };
  const read = { worker: "jive-compute-test/b", repo: SOURCE, branch: "main", commit: "c1", write: "EROFS" };
  await t.run(async (ctx) => {
    for (const [task, writtenAt, body] of [
      ["task-1", 10, fetched],
      ["task-2", 15, fetched],
      ["task-1", 20, read],
      ["task-1", 30, { anything: "else" }],
    ] as const) {
      const ref = await ctx.storage.store(new Blob([JSON.stringify(body)]));
      await ctx.db.insert("workerFiles", { ref, name: "mirror.json", size: 1, workflow, task, device: "compute:x", writtenAt });
    }
  });
  expect(await t.action(reports, { task: "task-1" })).toEqual([
    { step: "fetchFromMirror", writtenAt: 10, worker: "jive-compute-test/a", commit: "c1", enteredAt: 5, mirrorPackKib: 900, freshCloneMs: 4000 },
    { step: "readFromMirror", writtenAt: 20, worker: "jive-compute-test/b", commit: "c1", refusedWrite: true },
    { step: "unreadable", writtenAt: 30 },
  ]);
});

test("every function of the lease is internal, so only the deployment's key reaches it", () => {
  const functions = Object.values(computeMirrorCheck).filter((one) => typeof one === "object" || typeof one === "function");
  expect(functions).toHaveLength(17);
  for (const one of functions) {
    expect(one).toHaveProperty("isInternal", true);
    expect(one).not.toHaveProperty("isPublic");
  }
});
