import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { defineSchema, internalMutationGeneric, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { lineIdOf } from "@jive-sh/workflow-platform";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { Array, Option, Record } from "effect";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import { workflowNames } from "../dist/convex/installed";
import { workflows as installed } from "../dist/convex/installedWorkflows";
import { platformOf } from "../dist/convex/platform";
import schema from "../dist/convex/schema";
import { guardedRegistration } from "../dist/convex/skillRefinementRegistration";
import * as installation from "../dist/convex/workflows";
import { NOTHING } from "./answers";
import { modelGroups, platformModules } from "./refinement-platform";

/** When a new version of Skill refinement may be registered over the one that runs. */

const source = Option.getOrThrow(skillRefinement.package);
const EARLIER = { version: "eb7880a6", package: { ...source, version: "0.8.0" } };
const DRAFTS = lineIdOf({ from: { step: "classify", endState: "classified" }, to: { step: "draft" } });
const ENTRY = lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } });
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };

describe("on a platform that answers what each test says", () => {
  /** The platform: the registered version, and the tasks at each step and on each line. */
  const platform: {
    registered: unknown;
    steps: ReadonlyArray<{ step: string; tasks: number }>;
    lines: ReadonlyArray<{ line: string; tasks: number }>;
  } = { registered: EARLIER, steps: [], lines: [] };
  const registered = Array.empty<string>();
  beforeEach(() => {
    Object.assign(platform, { registered: EARLIER, steps: [{ step: "draft", tasks: 0 }], lines: [{ line: DRAFTS, tasks: 0 }] });
    registered.length = 0;
  });

  const fixture = () => {
    const t = convexTest(schema, {
      "./app/_generated/api.ts": async () => ({}),
      "./app/workflows.ts": async () => ({
        registerOne: guardedRegistration(skillRefinement),
        registerDefinition: internalMutationGeneric({
          args: { workflow: v.string(), hooks: v.any() },
          handler: (_, { workflow }) => {
            registered.push(workflow);
          },
        }),
      }),
    });
    t.registerComponent("skillRefinement", defineSchema({}), {
      "./platform/_generated/api.ts": async () => ({}),
      "./platform/workflows.ts": async () => ({
        get: queryGeneric({ args: { workflow: v.string() }, handler: () => platform.registered }),
        counts: queryGeneric({ args: { workflow: v.string() }, handler: () => ({ steps: [...platform.steps], lines: [...platform.lines] }) }),
      }),
    });
    return t;
  };
  const register = (workflow: string = skillRefinement.name) =>
    fixture().mutation(makeFunctionReference<"mutation">("workflows:registerOne"), { workflow, hooks });
  const refused = async () => {
    await expect(register()).rejects.toThrow("SkillRefinementInProgress");
    expect(registered).toEqual([]);
  };
  const accepted = async () => {
    await register();
    expect(registered).toEqual([skillRefinement.name]);
  };

  describe("a new version", () => {
    test("is registered over none, and over nothing that waits or runs", async () => {
      await accepted();
      registered.length = 0;
      Object.assign(platform, { registered: NOTHING, steps: [{ step: "draft", tasks: 1 }] });
      await accepted();
    });

    test("waits for a running or interrupted step, whatever else", async () => {
      platform.steps = [
        { step: "calibrate", tasks: 0 },
        { step: "draft", tasks: 1 },
      ];
      await refused();
      platform.lines = [{ line: DRAFTS, tasks: 1 }];
      await refused();
    });

    test("doesn't wait for tasks that haven't begun", async () => {
      platform.lines = [
        { line: ENTRY, tasks: 5 },
        { line: DRAFTS, tasks: 0 },
      ];
      await accepted();
    });

    test.each([
      { name: "the version 0.11.0 took over from", current: EARLIER },
      { name: "another version", current: { ...EARLIER, package: { ...EARLIER.package, version: "0.10.0" } } },
      { name: "no package", current: { version: EARLIER.version } },
    ])("waits for a task that has begun on $name, even one it could read", async ({ current }) => {
      Object.assign(platform, {
        registered: current,
        lines: [
          { line: ENTRY, tasks: 5 },
          { line: DRAFTS, tasks: 1 },
        ],
      });
      await refused();
    });
  });

  describe("the version that is registered already", () => {
    const busy = { steps: [{ step: "draft", tasks: 1 }], lines: [{ line: DRAFTS, tasks: 1 }] };

    test("is registered again whatever runs", async () => {
      Object.assign(platform, { ...busy, registered: { version: "any", package: source } });
      await accepted();
    });

    test.each([
      { name: "name", changed: { name: "other" } },
      { name: "repository", changed: { repository: "https://github.com/jive-sh/other" } },
      { name: "version", changed: { version: "0.9.0" } },
    ])("is another one when its $name differs", async ({ changed }) => {
      Object.assign(platform, { ...busy, registered: { version: "any", package: { ...source, ...changed } } });
      await refused();
    });
  });

  test("another workflow is registered without a look at this one", async () => {
    Object.assign(platform, { steps: [{ step: "draft", tasks: 1 }] });
    await register("computeCheck");
    expect(registered).toEqual(["computeCheck"]);
  });
});

describe("a deploy's registration of every installed workflow", () => {
  const workflow = skillRefinement.name;
  const refinement = platformOf(workflow);
  const createTask = makeFunctionReference<"mutation">("workflows:createTask");
  const registerAll = makeFunctionReference<"action">("workflows:register");

  /** The organization with every installed workflow's platform, and an earlier Skill refinement registered with a task begun. */
  async function organization() {
    const t = convexTest(schema, {
      "./app/_generated/api.ts": async () => ({}),
      "./app/workflows.ts": async () => installation,
    });
    for (const name of workflowNames) t.registerComponent(name, platformSchema, platformModules);
    await t.mutation(refinement.workflows.register, { graph: skillRefinement.graph, package: { ...source, version: "0.10.0" }, hooks });
    await t.mutation(refinement.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
    const create = (item: string): Promise<unknown> =>
      t.mutation(createTask, { workflow, fields: { item, machine: "machine" }, files: [{ name: "item.md", ref: item }] });
    const begun = String(await create("begun"));
    // Calibrate runs on a drafting model, which a take names.
    const modelChoice = { ...Option.getOrThrow(Array.head(Option.getOrThrow(Record.get(modelGroups, "drafting")).choices)), connector: "Fixture" };
    const run = Option.getOrThrow(
      Option.fromNullOr(
        await t.mutation(refinement.worker.take, { worker: "machine", steps: [{ workflow, step: "calibrate", modelChoice }], leaseMs: 60_000 }),
      ),
    ).run;
    const waiting = String(await create("waiting"));
    const read = async (task: string) => Option.fromNullOr(await t.query(refinement.tasks.get, { task }));
    return { t, run, begun: () => read(begun), waiting: () => read(waiting) };
  }
  /** A workflow's registration: none for one never registered. */
  const registrationOf = async (t: ReturnType<typeof convexTest>, name: string) =>
    Option.fromNullOr(await t.query(platformOf(name).workflows.get, { workflow: name }));
  /** The package a workflow's registration says it comes from. */
  const packageOf = async (t: ReturnType<typeof convexTest>, name: string) =>
    Option.flatMap(await registrationOf(t, name), (registration) => Option.fromUndefinedOr(registration.package));
  /** Whether each installed workflow but `except` is registered with the graph this deploy installs. */
  const registeredFromThisDeploy = async (t: ReturnType<typeof convexTest>, except: ReadonlyArray<string>) => {
    for (const definition of installed.filter(({ name }) => !except.includes(name))) {
      expect(Option.map(await registrationOf(t, definition.name), ({ graph }) => graph)).toEqual(Option.some(definition.graph));
    }
  };

  test("holds only Skill refinement while one of its tasks has begun, and registers every other workflow", async () => {
    const f = await organization();
    const before = [await f.begun(), await f.waiting()];
    const refusal = f.t.action(registerAll, {});
    await expect(refusal).rejects.toThrow(`1 of ${installed.length} workflows kept their old registration`);
    await expect(refusal).rejects.toThrow("SkillRefinementInProgress");
    expect(await packageOf(f.t, workflow)).toEqual(Option.some({ ...source, version: "0.10.0" }));
    expect([await f.begun(), await f.waiting()]).toEqual(before);
    await registeredFromThisDeploy(f.t, [workflow]);
  });

  test("registers all nine once the begun task has ended, keeping the one that waits at its entry", async () => {
    const f = await organization();
    await f.t.mutation(refinement.worker.complete, { workflow, run: f.run, endState: "notUsable" });
    const maybeWaiting = await f.waiting();
    await f.t.action(registerAll, {});
    expect(installed).toHaveLength(9);
    await registeredFromThisDeploy(f.t, []);
    expect(await packageOf(f.t, workflow)).toEqual(Option.some(source));
    expect(await f.waiting()).toEqual(maybeWaiting);
  });
});
