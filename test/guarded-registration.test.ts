import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { defineSchema, internalMutationGeneric, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { lineIdOf } from "@jive-sh/workflow-platform";
import { Array, Option } from "effect";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import schema from "../dist/convex/schema";
import { guardedRegistration } from "../dist/convex/skillRefinementRegistration";
import { NOTHING } from "./answers";

/** When a new version of Skill refinement may be registered over the one that runs, on a platform that answers what each test says. */

const source = Option.getOrThrow(skillRefinement.package);
const EARLIER = { version: "eb7880a6", package: { ...source, version: "0.8.0" } };
const sha = "a".repeat(64);
const waiting = (index: number) => ({
  line: DRAFTS,
  task: `task-${index}`,
  startedBy: "task",
  enteredAt: index,
  fields: {
    item: `item-${index}`,
    machine: "machine",
    inputs: sha,
    progressSha: sha,
    round: 1,
    classified: { skill: "fixture", section: "test", sectionConfidence: 1, kind: "correction", kindConfidence: 1, jevModel: "jev-latest" },
  },
  files: ["item.md", "progress.json"].map((name) => ({ name, ref: `ref-${name}-${index}` })),
});
const DRAFTS = lineIdOf({ from: { step: "classify", endState: "classified" }, to: { step: "draft" } });
const ENTRY = lineIdOf({ from: { event: "task" }, to: { step: "calibrate" } });

/** The platform: the registered version, the tasks at each step and on each line, and the queue it lists for an upgrade. */
const platform: {
  registered: unknown;
  steps: ReadonlyArray<{ step: string; tasks: number }>;
  lines: ReadonlyArray<{ line: string; tasks: number }>;
  pending: unknown;
} = { registered: EARLIER, steps: [], lines: [], pending: [] };
const asked = Array.empty<unknown>();
const registered = Array.empty<string>();
beforeEach(() => {
  Object.assign(platform, { registered: EARLIER, steps: [{ step: "draft", tasks: 0 }], lines: [{ line: DRAFTS, tasks: 0 }], pending: [] });
  asked.length = 0;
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
    "./platform/places.ts": async () => ({
      pendingForUpgrade: queryGeneric({
        args: { workflow: v.string(), lines: v.array(v.string()) },
        handler: (_, args) => {
          asked.push(args);
          return platform.pending;
        },
      }),
    }),
  });
  return t;
};
const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end", timerTurnDue: "timer" };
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
    Object.assign(platform, { lines: [{ line: DRAFTS, tasks: 1 }], pending: [waiting(1)] });
    await refused();
  });

  test("doesn't wait for tasks that haven't begun", async () => {
    platform.lines = [
      { line: ENTRY, tasks: 5 },
      { line: DRAFTS, tasks: 0 },
    ];
    await accepted();
    expect(asked).toEqual([]);
  });

  test("takes over a queue it can read, once it has seen every task in it", async () => {
    Object.assign(platform, {
      lines: [
        { line: ENTRY, tasks: 5 },
        { line: DRAFTS, tasks: 2 },
      ],
      pending: [waiting(1), waiting(2)],
    });
    await accepted();
    expect(asked).toEqual([{ workflow: skillRefinement.name, lines: [DRAFTS] }]);
  });

  test.each([
    { name: "is too large to list", pending: NOTHING },
    { name: "lists fewer than wait", pending: [waiting(1)] },
    { name: "lists more than wait", pending: [waiting(1), waiting(2), waiting(3)] },
    { name: "lists one twice", pending: [waiting(1), waiting(1)] },
    { name: "has one it can't read", pending: [waiting(1), { ...waiting(2), startedBy: "timer" }] },
  ])("doesn't take over a queue that $name", async ({ pending }) => {
    Object.assign(platform, { lines: [{ line: DRAFTS, tasks: 2 }], pending });
    await refused();
  });

  test.each([
    { name: "another version", current: { ...EARLIER, package: { ...EARLIER.package, version: "0.7.0" } } },
    { name: "another graph", current: { ...EARLIER, version: "other" } },
    { name: "no package", current: { version: EARLIER.version } },
  ])("takes over no queue of $name, and doesn't look at it", async ({ current }) => {
    Object.assign(platform, { registered: current, lines: [{ line: DRAFTS, tasks: 1 }], pending: [waiting(1)] });
    await refused();
    expect(asked).toEqual([]);
  });
});

describe("the version that is registered already", () => {
  const busy = { steps: [{ step: "draft", tasks: 1 }], lines: [{ line: DRAFTS, tasks: 1 }], pending: NOTHING };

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
