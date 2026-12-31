import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows";
import { platformOf } from "../dist/convex/platform";
import { adminSession } from "./sessions";
import { claim, leaseMs, machine, pool, registration, take, unbound, withComputeSessions } from "./compute-fixture";

/**
 * The file store check keeps its machine warm, so the launcher starts it with no fixed lifetime and the machine calls the
 * launcher's two public functions with its own session: `renew` for a later session and `waiting` to watch for tasks.
 */

withComputeSessions();

/** What a warm machine sends about its own launch. */
type MachineCall = { worker: string; sessionToken: string };
type Renewal = { status: "renewed"; sessionToken: string; expiresAt: number } | { status: "refused"; reason: string };
type Waiting = { status: "stop" } | { status: "waiting"; paused: boolean; heads: Array<string>; running: number; limit: number };
const renew = makeFunctionReference<"mutation", MachineCall, Renewal>("computeLauncher:renew");
const waiting = makeFunctionReference<"query", MachineCall, Waiting>("computeLauncher:waiting");
const createTask = makeFunctionReference<"mutation">("workflows:createTask");
const steps = [{ workflow: "computeCheck", step: "onMachine" }];

/** The file store check's machine, started by the launcher for one waiting task, with the session the connector gave it. */
async function startWarmMachine() {
  const t = await unbound();
  await t.mutation(platformOf("computeCheck").workflows.register, { ...registration, graph: computeCheck.graph });
  const task = await t.mutation(createTask, { workflow: "computeCheck", event: "request", fields: {} });
  await t.mutation(claim, { workflow: "computeCheck" });
  await t.finishAllScheduledFunctions(() => {});
  const row = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").unique())));
  const sessionToken = Option.getOrThrow(Option.fromUndefinedOr(t.sessions.get(row.worker)));
  return { t, task, row, sessionToken };
}

test("the file store check's machine has no fixed lifetime and is told which launcher renews its session", async () => {
  const { t, row } = await startWarmMachine();
  const spec = Option.getOrThrow(Option.fromUndefinedOr(t.specs.get(row.worker)));
  expect(spec).not.toHaveProperty("timeoutSeconds");
  expect(spec.environment).toMatchObject({ JIVE_LAUNCHER_MODULE: "computeLauncher", JIVE_SESSION_EXPIRES_AT: String(row.deadline) });
  // Its session reaches 30 minutes past one task's limit, which still limits each task.
  const { machine: assigned } = Option.getOrThrow(Option.fromUndefinedOr(row.assignment));
  expect(assigned.timeoutSeconds).toBe(600);
  expect(row.deadline - row.startedAt).toBe((600 + 30 * 60) * 1000);
});

test("renew and waiting answer the machine's own launch, and a renewal ends the session it replaces", async () => {
  const { t, task, row, sessionToken } = await startWarmMachine();
  expect(await t.query(waiting, { worker: row.worker, sessionToken })).toMatchObject({
    status: "waiting",
    paused: false,
    heads: [expect.any(String)],
    running: 0,
    limit: 1,
  });
  const renewed = await t.mutation(renew, { worker: row.worker, sessionToken });
  expect(renewed).toMatchObject({ status: "renewed" });
  if (renewed.status !== "renewed") return;
  expect(renewed.sessionToken).not.toBe(sessionToken);
  expect(renewed.expiresAt).toBeGreaterThanOrEqual(row.deadline);
  // The old session ends with the renewal: it learns nothing, renews nothing and takes nothing.
  expect(await t.query(waiting, { worker: row.worker, sessionToken })).toEqual({ status: "stop" });
  expect(await t.mutation(renew, { worker: row.worker, sessionToken })).toEqual({ status: "refused", reason: "no live launch has this session" });
  const maybeTakenWithOld = await machine(t, row.worker)
    .mutation(take, { steps, leaseMs })
    .then(Option.fromNullishOr, () => Option.none());
  expect(Option.isNone(maybeTakenWithOld)).toBe(true);
  // The new one is the launch's, and takes the waiting task.
  const current = { worker: row.worker, sessionToken: renewed.sessionToken };
  expect(await t.query(waiting, current)).toMatchObject({ status: "waiting" });
  t.sessions.set(row.worker, renewed.sessionToken);
  expect(await machine(t, row.worker).mutation(take, { steps, leaseMs })).toMatchObject({ task: { id: task } });
});

test("renew and waiting refuse a session for another machine, a person's session and an unknown one", async () => {
  const { t, row, sessionToken } = await startWarmMachine();
  const person = await adminSession(t, { account: "member" });
  for (const call of [
    { worker: `${pool}/another`, sessionToken },
    { worker: row.worker, sessionToken: person.sessionToken },
    { worker: row.worker, sessionToken: "jive_org_unrecognized" },
    { worker: "renovate/sweep", sessionToken },
  ]) {
    expect(await t.query(waiting, call)).toEqual({ status: "stop" });
    expect(await t.mutation(renew, call)).toMatchObject({ status: "refused" });
  }
  // None of them moved the launch's deadline.
  const after = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.get(row._id))));
  expect(after.deadline).toBe(row.deadline);
});
