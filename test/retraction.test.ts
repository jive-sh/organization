import { describe, expect, test } from "bun:test";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array, Option, pipe, Predicate } from "effect";
import { WORKER_ISSUER } from "jive-abstract-organization/app/index.js";
import { retraction } from "jive-agentic-workflow-skill-refinement";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import * as computeProof from "../src/convex/computeProof";
import http from "../src/convex/http";
import { organization } from "../src/convex/organization";
import schema from "../src/convex/schema";
import * as workers from "../src/convex/workers";
import * as installation from "../src/convex/workflows";
import { skillRefinement as earlier } from "../.files/legacy/v08/generated/workflows";
import { at, recordOf } from "./answers";
import { issuer, withWorkerSigning } from "./compute-fixture";
import { offers, platformModules } from "./refinement-platform";

/**
 * Taking back a feedback item handed over by mistake: `POST /worker/feedback/retract`, what `skill-sync retract` calls, through
 * this organization's own route, worker functions and registered workflow.
 */

const workflow = skillRefinement.name;
const source = Option.getOrThrow(skillRefinement.package);
withWorkerSigning();

const ITEM = "2026-12-28T00-00-00-sent-by-mistake";
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
/** What this server's own token says of the machine an owner handed the item over from. */
const LAPTOP = {
  issuer,
  subject: "owner",
  organization,
  purpose: "intake",
  workerKind: "managed",
  device: "laptop",
  deviceName: "laptop",
  workflows: [workflow],
};
const OF_ANOTHER_WORKFLOW = { ...LAPTOP, workflows: ["computeCheck"] };
/** A whole pass, each step with the end that leads to the next. */
const PASS = [
  { step: "calibrate", endState: "usable" },
  { step: "classify", endState: "classified" },
  { step: "draft", endState: "drafted" },
  { step: "choose", endState: "chosen" },
  { step: "retire", endState: "retired" },
  { step: "ab", endState: "written" },
  { step: "judge", endState: "winner" },
  { step: "install", endState: "installed" },
];
type Mutation = "registerOne" | "requeueTask" | "timerTurnDue" | "setTaskFields";
const ofWorkflows = (name: Mutation) => makeFunctionReference<"mutation", Record<string, unknown>>(`workflows:${name}`);
const ofWorkers = (name: "take" | "complete" | "fail" | "withdrawTask") => makeFunctionReference<"mutation", Record<string, unknown>>(`workers:${name}`);

async function server(registered: "this version" | "an earlier version" = "this version") {
  const t = convexTest(schema, {
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/http.ts": async () => ({ default: http }),
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
  });
  const component = t.registerComponent<ComponentApi>(workflow, platformSchema, platformModules);
  const register = () => t.mutation(ofWorkflows("registerOne"), { workflow, hooks });
  if (registered === "this version") await register();
  else await t.mutation(component.workflows.register, { graph: earlier.graph, package: Option.getOrThrow(earlier.package), hooks });
  await t.mutation(component.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  const machine = t.withIdentity({ ...LAPTOP, purpose: "work" });
  const post = async (path: string, body: object, caller: Pick<typeof t, "fetch"> = t.withIdentity(LAPTOP)) => {
    const response = await caller.fetch(path, { method: "POST", body: JSON.stringify(body) });
    const answer: unknown = await response.json();
    return { status: response.status, answer };
  };
  const take = async (step: string, version: string = source.version) =>
    Option.fromNullOr<unknown>(
      await machine.mutation(ofWorkers("take"), {
        worker: "laptop",
        steps: [{ workflow, step }],
        leaseMs: 60_000,
        packageVersions: { [workflow]: version },
        modelGroups: true,
        modelOffers: offers,
      }),
    );
  const taken = async (step: string) => String(at(Option.getOrThrow(await take(step)), "run"));
  const complete = (run: string, endState: string, more: object = {}) => machine.mutation(ofWorkers("complete"), { workflow, run, endState, ...more });
  return {
    t,
    component,
    machine,
    register,
    take,
    taken,
    complete,
    add: async (caller: Pick<typeof t, "fetch"> = t.withIdentity(LAPTOP)) =>
      String(at(await post("/worker/feedback", { item: ITEM, text: "handed over by mistake" }, caller), "answer", "task")),
    post,
    retract: (caller: Pick<typeof t, "fetch"> = t.withIdentity(LAPTOP)) => post("/worker/feedback/retract", { item: ITEM }, caller),
    /** Runs every step before `step`, each to the end that leads on, and takes `step`. */
    reach: async (step: string) => {
      for (const before of Array.takeWhile(PASS, (one) => one.step !== step)) await complete(await taken(before.step), before.endState);
      return taken(step);
    },
    read: (task: string): Promise<unknown> => t.query(component.tasks.get, { task }),
    /** Whether any step at all is given a task now. */
    isIdle: async () => {
      for (const { step } of PASS) if (Option.isSome(await take(step))) return false;
      return true;
    },
  };
}
const endOf = (task: unknown) => Option.liftPredicate(Predicate.isString)(recordOf(task)["endedAs"]);
const endOfStep = (step: string) => Option.getOrThrow(Array.findFirst(PASS, (one) => one.step === step)).endState;

describe("the item's place decides", () => {
  test("waiting: it ends retracted at once, and no step is given it", async () => {
    const s = await server();
    const task = await s.add();
    expect(await s.retract()).toEqual({ status: 200, answer: { outcome: "retracted", task, changesThatStay: [] } });
    expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
    expect(await s.isIdle()).toBe(true);
  });

  test.each(["calibrate", "classify", "draft", "ab", "judge"])(
    "inside %s, which writes nothing outside: it ends retracted when the step ends",
    async (step) => {
      const s = await server();
      const task = await s.add();
      const run = await s.reach(step);
      expect(await s.retract()).toMatchObject({ status: 200, answer: { outcome: "retractedWhenStepEnds", task, step } });
      expect(endOf(await s.read(task))).toEqual(Option.none());
      await s.complete(run, endOfStep(step));
      expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
      expect(await s.isIdle()).toBe(true);
    },
  );

  test.each([
    { step: "choose", stays: ["choose"] },
    { step: "retire", stays: ["choose", "retire"] },
  ])("inside $step, which writes outside: it is refused until the step ends, and then the answer names what stays", async ({ step, stays }) => {
    const s = await server();
    const task = await s.add();
    const run = await s.reach(step);
    const before = await s.read(task);
    expect(await s.retract()).toEqual({ status: 409, answer: { outcome: "inStep", task, step } });
    expect(await s.read(task)).toEqual(before);
    await s.complete(run, endOfStep(step));
    expect(await s.retract()).toMatchObject({
      status: 200,
      answer: {
        outcome: "retracted",
        task,
        changesThatStay: Object.entries(retraction.changesThatStay).flatMap(([name, words]) =>
          stays.some((one) => one === name) ? [{ step: name, stays: words }] : [],
        ),
      },
    });
    expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
    expect(await s.isIdle()).toBe(true);
  });

  test("inside Install: it is refused, and an installed item is kept", async () => {
    const s = await server();
    const task = await s.add();
    const run = await s.reach("install");
    expect(await s.retract()).toEqual({ status: 409, answer: { outcome: "inStep", task, step: "install" } });
    await s.complete(run, "installed");
    const installed = await s.read(task);
    expect(await s.retract()).toMatchObject({ status: 409, answer: { outcome: "ended", task, endedAs: "installed" } });
    expect(await s.read(task)).toEqual(installed);
  });

  test("ended without an install: it moves to retracted", async () => {
    const s = await server();
    const task = await s.add();
    await s.complete(await s.taken("calibrate"), "notUsable");
    expect(endOf(await s.read(task))).toEqual(Option.some("judgeNotCalibrated"));
    expect(await s.retract()).toMatchObject({ status: 200, answer: { outcome: "retracted", task } });
    expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
  });
});

/** A request to `POST /worker/token` for a token to hand over and retract feedback, signed by the machine that sends it. */
async function askForToken({
  t,
  role,
  signedBy,
}: {
  t: Awaited<ReturnType<typeof server>>["t"];
  role: "owner" | "member";
  signedBy: "this machine" | "another machine";
}) {
  const machineKey = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = await machineKey();
  const signer = signedBy === "this machine" ? key : await machineKey();
  const base64url = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url");
  const signedAt = Date.now();
  const access = "an.access.token";
  const tokenHash = new Bun.CryptoHasher("sha256").update(access).digest("hex");
  const message = ["jive-organization-worker", organization, "intake", signedAt, tokenHash].join("\n");
  const signature = base64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.privateKey, new TextEncoder().encode(message)));
  const { subject, device, deviceName } = LAPTOP;
  const devicePublicKey = base64url(await crypto.subtle.exportKey("raw", key.publicKey));
  const response = await t
    .withIdentity({ issuer: WORKER_ISSUER, subject, organization, role, device, deviceName, devicePublicKey, deviceExpiresAt: signedAt + 120_000 })
    .fetch("/worker/token", {
      method: "POST",
      headers: { authorization: `Bearer ${access}` },
      body: JSON.stringify({ purpose: "intake", signedAt, signature }),
    });
  const answer: unknown = await response.json();
  return { status: response.status, answer };
}

describe("only an owner's machine is given the token that retracts", () => {
  test("an owner's machine gets one for Skill refinement alone, which retracts its item", async () => {
    const s = await server();
    const { status, answer } = await askForToken({ t: s.t, role: "owner", signedBy: "this machine" });
    expect(status).toBe(200);
    const payload = Option.getOrThrow(Array.get(String(at(answer, "token")).split("."), 1));
    const { iss, sub, ...claims } = recordOf(JSON.parse(Buffer.from(payload, "base64url").toString()));
    expect({ iss, sub, ...claims }).toMatchObject({ iss: issuer, sub: "owner", organization, purpose: "intake", device: "laptop", workflows: [workflow] });
    const machine = s.t.withIdentity({ ...LAPTOP, ...claims, issuer: String(iss), subject: String(sub) });
    const task = await s.add(machine);
    expect(await s.retract(machine)).toMatchObject({ status: 200, answer: { outcome: "retracted", task } });
  });

  test("a member who isn't an owner gets none, and neither does a request another machine signed", async () => {
    const { t } = await server();
    const refused = { status: 403, answer: { error: "Worker grant is unavailable." } };
    expect(await askForToken({ t, role: "member", signedBy: "this machine" })).toEqual(refused);
    expect(await askForToken({ t, role: "owner", signedBy: "another machine" })).toEqual(refused);
  });
});

describe("only the machine that added an item retracts it", () => {
  const REFUSED = { status: 403, answer: { refused: true, reason: "This worker's token doesn't allow this." } };

  test.each([
    { name: "the same owner's other machine", identity: { ...LAPTOP, device: "desktop", deviceName: "desktop" } },
    { name: "another machine that took the same name", identity: { ...LAPTOP, device: "desktop" } },
    { name: "another owner's machine", identity: { ...LAPTOP, subject: "other", device: "other-laptop", deviceName: "other-laptop" } },
  ])("$name finds no such item", async ({ identity }) => {
    const s = await server();
    const task = await s.add();
    const before = await s.read(task);
    expect(await s.retract(s.t.withIdentity(identity))).toEqual({ status: 404, answer: { outcome: "notFound" } });
    expect(await s.read(task)).toEqual(before);
  });

  test("two machines that added an item by the same name each retract only their own", async () => {
    const s = await server();
    const other = s.t.withIdentity({ ...LAPTOP, device: "desktop", deviceName: "desktop" });
    const [mine, theirs] = [await s.add(), await s.add(other)];
    expect(theirs).not.toBe(mine);
    expect(await s.retract(other)).toMatchObject({ answer: { outcome: "retracted", task: theirs } });
    expect(endOf(await s.read(mine))).toEqual(Option.none());
  });

  test.each([
    { name: "a token to take work, even the same machine's", identity: { ...LAPTOP, purpose: "work" } },
    { name: "a token for another workflow", identity: OF_ANOTHER_WORKFLOW },
    { name: "another organization's token", identity: { ...LAPTOP, organization: "other" } },
    { name: "a token somebody else signed", identity: { ...LAPTOP, issuer: "https://other.convex.site" } },
    { name: "a compute worker's token", identity: { ...LAPTOP, device: "compute:one" } },
    { name: "a member signed in to the app", identity: { issuer: WORKER_ISSUER, subject: "owner", organization, role: "owner" } },
  ])("$name is refused", async ({ identity }) => {
    const s = await server();
    const task = await s.add();
    const before = await s.read(task);
    expect(await s.retract(s.t.withIdentity(identity))).toEqual(REFUSED);
    expect(await s.read(task)).toEqual(before);
  });

  test("someone signed out is refused", async () => {
    const s = await server();
    const task = await s.add();
    expect(await s.retract(s.t)).toEqual(REFUSED);
    expect(endOf(await s.read(task))).toEqual(Option.none());
  });

  test("the version of the machine's worker doesn't matter to a retraction, and still decides who takes work", async () => {
    const s = await server();
    const task = await s.add();
    expect(await s.take("calibrate", "0.9.1")).toEqual(Option.none());
    expect(await s.retract()).toMatchObject({ status: 200, answer: { outcome: "retracted", task } });
  });

  test("the function behind it is internal, and takes no other workflow and no other end", async () => {
    const s = await server();
    const task = await s.add();
    expect(workers.withdrawTask).toHaveProperty("isInternal", true);
    const withdraw = (change: object) => s.t.mutation(ofWorkers("withdrawTask"), { workflow, task, endState: "retracted", note: "a test", ...change });
    await expect(withdraw({ workflow: "computeCheck" })).rejects.toThrow("Validator error");
    await expect(withdraw({ endState: "installed" })).rejects.toThrow("Validator error");
    expect(endOf(await s.read(task))).toEqual(Option.none());
  });
});

describe("a retracted item stays retracted", () => {
  const retracted = async () => {
    const s = await server();
    const task = await s.add();
    await s.retract();
    return { ...s, task };
  };

  test("retracting it again, or handing it over again, changes nothing", async () => {
    const s = await retracted();
    const before = await s.read(s.task);
    expect(await s.retract()).toMatchObject({ status: 200, answer: { outcome: "alreadyRetracted", task: s.task } });
    expect(await s.post("/worker/feedback", { item: ITEM, text: "handed over by mistake" })).toMatchObject({ answer: { task: s.task, added: false } });
    expect(await s.read(s.task)).toEqual(before);
    expect(await s.isIdle()).toBe(true);
  });

  test("a request to run it again is refused, and a change of its fields starts nothing", async () => {
    const s = await retracted();
    await expect(s.t.mutation(ofWorkflows("requeueTask"), { workflow, task: s.task, event: "request", note: "again" })).rejects.toThrow("never sent back");
    await s.t.mutation(ofWorkflows("setTaskFields"), { workflow, task: s.task, fields: { round: 2 } });
    expect(endOf(await s.read(s.task))).toEqual(Option.some("retracted"));
    expect(await s.isIdle()).toBe(true);
  });

  test("a turn of the timer that sends it back is ignored, while it sends a parked item back", async () => {
    const s = await server();
    const parked = await s.add();
    await s.complete(await s.taken("calibrate"), "notUsable");
    const second = s.t.withIdentity({ ...LAPTOP, device: "desktop", deviceName: "desktop" });
    const gone = await s.add(second);
    await s.retract(second);
    const { generation } = await s.t.query(s.component.tasks.migrationOwner, { workflow });
    await s.t.mutation(ofWorkflows("timerTurnDue"), { workflow, event: "timer.5.minute", generation });
    const sendBack = (task: string) => ({ workflow, task, note: "sent back to be run again", requeue: { event: "request" } });
    await s.complete(await s.taken("requeueDue"), "checked", { others: [sendBack(gone), sendBack(parked)] });
    expect(endOf(await s.read(gone))).toEqual(Option.some("retracted"));
    expect(at(Option.getOrThrow(await s.take("calibrate")), "task", "id")).toBe(parked);
  });

  test("a step that was running when it was retracted leads nowhere, whether it fails or ends", async () => {
    for (const report of ["fail", "complete"] as const) {
      const s = await server();
      const task = await s.add();
      const run = await s.taken("calibrate");
      await s.retract();
      if (report === "fail") await s.machine.mutation(ofWorkers("fail"), { workflow, run, error: "a test" });
      else await s.complete(run, "usable");
      expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
      expect(await s.isIdle()).toBe(true);
      await expect(s.complete(run, "usable")).rejects.toThrow("not running");
    }
  });
});

describe("a change of version", () => {
  test("an earlier version without the end refuses a retraction and leaves the item as it was", async () => {
    const s = await server("an earlier version");
    const task = await s.add();
    const before = await s.read(task);
    expect(await s.retract()).toMatchObject({ status: 409, answer: { outcome: "notRetractableYet", task } });
    expect(await s.read(task)).toEqual(before);
    await s.register();
    expect(await s.retract()).toMatchObject({ status: 200, answer: { outcome: "retracted", task } });
  });

  test("a retracted item holds no change, and one that is to end retracted holds it until its step ends", async () => {
    const s = await server();
    const { graph } = skillRefinement;
    await s.t.mutation(s.component.workflows.register, { graph, package: { ...source, version: "0.10.9" }, hooks });
    const task = await s.add();
    // The version this server has is not the registered one, so its worker takes the step through the platform itself.
    const { run } = Option.getOrThrow(
      Option.fromNullOr(
        await s.t.mutation(s.component.worker.take, {
          worker: "laptop",
          leaseMs: 60_000,
          steps: [
            {
              workflow,
              step: "calibrate",
              modelChoice: { ...Option.getOrThrow(Array.head(offers.map(({ model, resource, connector }) => ({ model, resource, connector })))) },
            },
          ],
        }),
      ),
    );
    expect(await s.retract()).toMatchObject({ answer: { outcome: "retractedWhenStepEnds", task } });
    await expect(s.register()).rejects.toThrow("SkillRefinementInProgress");
    await s.t.mutation(s.component.worker.complete, { workflow, run, endState: "usable" });
    await s.register();
    expect(Option.getOrThrow(Option.fromNullOr(await s.t.query(s.component.workflows.get, { workflow })))).toMatchObject({
      package: { version: source.version },
    });
    expect(endOf(await s.read(task))).toEqual(Option.some("retracted"));
    await expect(s.t.mutation(ofWorkflows("requeueTask"), { workflow, task, event: "request", note: "again" })).rejects.toThrow("never sent back");
  });
});

test("the package's settings name an end this server registers, which nothing leaves", () => {
  const { endStates, lines } = skillRefinement.graph;
  expect(endStates).toContain(retraction.endState);
  expect(lines.filter(({ from, to }) => [from, to].some((place) => "end" in place && place.end === retraction.endState))).toEqual([]);
  const writingOutside = skillRefinement.graph.steps.filter((step) =>
    pipe(
      Option.fromUndefinedOr(step.activity),
      Option.flatMap((activity) => Option.fromUndefinedOr(activity.effects)),
      Option.exists(Array.some(({ op }) => op === "action")),
    ),
  );
  expect(new Set(Object.keys(retraction.changesThatStay))).toEqual(new Set(writingOutside.map(({ id }) => id)));
});
