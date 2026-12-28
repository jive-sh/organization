import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Array, Option, Record } from "effect";
import {
  connection,
  createdShareId,
  identity,
  localConnection,
  owner,
  plan,
  pool,
  reservedShareId,
  share,
  submission,
  vpcId,
  withWorkerSigning,
  workflow,
} from "./compute-fixture";
import { NEW_TASK, proofStages, replay, type Stage, type Step } from "./compute-stages";

/** Each check of the compute proof by itself: what may mount, keep and delete storage. One thing in a stage changes, and the proof has to notice. */

setDefaultTimeout(30_000);
withWorkerSigning();
const STAGES: Array<Readonly<Record<Step | "ended", Stage>>> = [];
beforeAll(async () => {
  process.env["CONVEX_SITE_URL"] = "https://fixture.convex.site";
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
  const { newWorkerSigningKey } = await import("jive-abstract-organization/app/index.js");
  process.env["WORKER_SIGNING_KEY"] = await newWorkerSigningKey();
  STAGES.push(await proofStages());
});
/** The same tables with nothing in them that the proof hasn't written yet. */
const stageAt = (name: Step | "ended"): Stage => structuredClone(Option.getOrThrow(Array.head(STAGES))[name]);

const only = <One>(rows: ReadonlyArray<One>): One => Option.getOrThrow(Array.head(rows));
const last = <One>(rows: ReadonlyArray<One>): One => Option.getOrThrow(Array.last(rows));
const proofIn = ({ proofs }: Stage) => only(proofs);
const launchIn = ({ launches }: Stage) => last(launches);
const leaseIn = ({ leases }: Stage) => last(leases);
const taskIn = ({ tasks }: Stage) => only(tasks);
const runIn = ({ runs, run }: Stage) => Option.getOrThrow(Record.get(runs, run));
const bindingIn = ({ bindings }: Stage, resource: string) => only(bindings.filter((binding) => binding.workflow === workflow && binding.resource === resource));
const withoutBinding = (stage: Stage, resource: string) => {
  stage.bindings = stage.bindings.filter((binding) => !(binding.workflow === workflow && binding.resource === resource));
};
const assignmentIn = (stage: Stage) => Option.getOrThrow(Option.fromUndefinedOr(launchIn(stage).assignment));
const identityIn = (stage: Stage) => Option.getOrThrow(Option.fromUndefinedOr(assignmentIn(stage).identity));
const receiptIn = (stage: Stage) => Option.getOrThrow(Option.fromUndefinedOr(launchIn(stage).receipt));
const mountIn = (stage: Stage) => only(assignmentIn(stage).machine.filesystems);
const shareIn = (stage: Stage) => Option.getOrThrow(Option.fromUndefinedOr(proofIn(stage).share));

type Change = (stage: Stage) => void;
type Changes = Readonly<Record<string, Change>>;
const named = (changes: Changes) => Record.toEntries(changes);
const proof = {
  target: makeFunctionReference<"query">("computeProof:placementTarget"),
  prior: makeFunctionReference<"query">("computeProof:priorPlacement"),
  active: makeFunctionReference<"query">("computeProof:activeWorkers"),
  call: makeFunctionReference<"action">("computeProof:callResource"),
  placed: makeFunctionReference<"mutation">("computeProof:placed"),
  complete: makeFunctionReference<"mutation">("computeProof:complete"),
  begin: makeFunctionReference<"mutation">("computeProof:begin"),
  arm: makeFunctionReference<"mutation">("computeProof:arm"),
  allocated: makeFunctionReference<"mutation">("computeProof:allocated"),
  submit: makeFunctionReference<"mutation">("computeProof:submit"),
  disable: makeFunctionReference<"mutation">("computeProof:disable"),
  removing: makeFunctionReference<"mutation">("computeProof:removing"),
  finish: makeFunctionReference<"mutation">("computeProof:finish"),
};
const OTHER = `${pool}/other`;
const storedProof = async (t: Awaited<ReturnType<typeof replay>>) =>
  last(await t.run((ctx) => ctx.db.query("computeProofs").withIndex("by_creation_time").take(256)));

describe("a live machine", () => {
  const target = async (stage: Stage) => (await replay(stage)).query(proof.target, { run: stage.run, step: stage.step });

  test.each(["seedInputs", "onMountedMachine", "cleanupInputs"] as const)("of %s is the one the launcher started for it", async (step) => {
    const stage = stageAt(step);
    const { worker } = launchIn(stage);
    expect(await target(stage)).toEqual({
      worker,
      connection: localConnection,
      id: pool,
      assignmentIdentity: identityIn(stage),
      caller: { organization: "jive-sh", holder: `workflow:${workflow}` },
    });
  });

  test("needs a proof", async () => {
    await expect(target({ ...stageAt("seedInputs"), proofs: [] })).rejects.toThrow("Missing proof");
  });

  test.each(
    named({
      "has no task": (stage) => {
        delete proofIn(stage).task;
      },
      "is over": (stage) => {
        proofIn(stage).disabledAt = 1;
      },
      "is another connection's": (stage) => {
        proofIn(stage).connection = "computeDigitalOcean:other";
      },
      "has no share": (stage) => {
        delete proofIn(stage).share;
      },
    }),
  )("is refused while the proof %s", async (_name, change) => {
    const stage = stageAt("onMountedMachine");
    change(stage);
    await expect(target(stage)).rejects.toThrow("Proof is not active");
  });

  test.each(
    named({
      "nobody leased": (stage) => {
        stage.leases = [];
      },
      "is another workflow's": (stage) => {
        leaseIn(stage).workflow = "computeCheck";
      },
      "is another task's": (stage) => {
        leaseIn(stage).task = "other";
      },
      "is another step's": (stage) => {
        leaseIn(stage).step = "seedInputs";
      },
      "a person's device leased": (stage) => {
        leaseIn(stage).device = launchIn(stage).worker;
      },
      "a machine outside the pool leased": (stage) => {
        leaseIn(stage).device = "compute:other/machine";
      },
      "has a task that is gone": (stage) => {
        stage.tasks = [];
      },
      "has another fixture": (stage) => {
        taskIn(stage).fields = { ...taskIn(stage).fields, fixture: "other" };
      },
      "has no fixture": (stage) => {
        taskIn(stage).fields = { requestedBy: plan.job };
      },
      "another job asked for": (stage) => {
        taskIn(stage).fields = { ...taskIn(stage).fields, requestedBy: "other" };
      },
      "the platform doesn't know": (stage) => {
        stage.runs = {};
      },
      "the platform has under another workflow": (stage) => {
        runIn(stage).workflow = "computeCheck";
      },
      "the platform has at another step": (stage) => {
        runIn(stage).step = "seedInputs";
      },
      "the platform has under another task": (stage) => {
        Object.assign(runIn(stage), { task: "other" });
      },
      "has ended": (stage) => {
        runIn(stage).status = "ended";
      },
      "has no pool": (stage) => {
        withoutBinding(stage, "machines");
      },
      "has a pool on another connection": (stage) => {
        bindingIn(stage, "machines").connection = "computeDigitalOcean:other";
      },
      "has another pool": (stage) => {
        bindingIn(stage, "machines").instance = "other";
      },
      "has a pool of another provider": (stage) => {
        bindingIn(stage, "machines").provider = "other";
      },
      "has a pool that is no pool": (stage) => {
        bindingIn(stage, "machines").type = "filesystem";
      },
      "may not use the input": (stage) => {
        stage.input.status = "refused";
      },
      "has an input on another connection": (stage) => {
        stage.input.bound.connection = "computeDigitalOcean:other";
      },
      "has another input": (stage) => {
        stage.input.bound.instance = OTHER;
      },
      "has an input of another provider": (stage) => {
        stage.input.bound.provider = "other";
      },
      "has an input that is no filesystem": (stage) => {
        stage.input.bound.type = "worker";
      },
      "has an input with another id": (stage) => {
        stage.input.bound.immutableId = createdShareId;
      },
    }),
  )("is refused when its run %s", async (_name, change) => {
    const stage = stageAt("onMountedMachine");
    change(stage);
    await expect(target(stage)).rejects.toThrow("does not own the pinned proof bindings");
  });

  test.each(
    named({
      "never launched": (stage) => {
        launchIn(stage).worker = OTHER;
      },
      "has no assignment": (stage) => {
        delete launchIn(stage).assignment;
      },
      "has an assignment nobody signed": (stage) => {
        delete assignmentIn(stage).identity;
      },
      "is another workflow's": (stage) => {
        launchIn(stage).workflow = "computeCheck";
      },
      "is another holder's": (stage) => {
        launchIn(stage).holder = "workflow:computeCheck";
      },
      "is another resource": (stage) => {
        launchIn(stage).resource = "other";
      },
      "is for another step": (stage) => {
        launchIn(stage).step = "seedInputs";
      },
      "has ended": (stage) => {
        launchIn(stage).state = "ended";
      },
      "has a cleanup nobody confirmed": (stage) => {
        launchIn(stage).cleanupUnconfirmed = true;
      },
      "is past its deadline": (stage) => {
        launchIn(stage).deadline = Date.now();
      },
      "is mounted elsewhere": (stage) => {
        assignmentIn(stage).mount = "other";
      },
      "is on another connection": (stage) => {
        launchIn(stage).connection = "other";
      },
      "has no receipt": (stage) => {
        delete launchIn(stage).receipt;
      },
      "has another organization's receipt": (stage) => {
        receiptIn(stage).organization = "acme";
      },
      "has another pool's receipt": (stage) => {
        receiptIn(stage).pool = "other";
      },
      "mounts nothing": (stage) => {
        assignmentIn(stage).machine.filesystems = [];
      },
      "mounts two": (stage) => {
        assignmentIn(stage).machine.filesystems.push(mountIn(stage));
      },
      "mounts another share": (stage) => {
        mountIn(stage).filesystem = OTHER;
      },
      "mounts it elsewhere": (stage) => {
        mountIn(stage).path = "/mnt/other";
      },
      "may write": (stage) => {
        mountIn(stage).readOnly = false;
      },
      "doesn't say it may only read": (stage) => {
        delete mountIn(stage).readOnly;
      },
    }),
  )("is refused when it %s", async (_name, change) => {
    const stage = stageAt("onMountedMachine");
    change(stage);
    await expect(target(stage)).rejects.toThrow("does not match the pinned proof assignment");
  });

  test("that may only read can't seed or clean the inputs, and one that may write doesn't have to say so", async () => {
    for (const step of ["seedInputs", "cleanupInputs"] as const) {
      const stage = stageAt(step);
      mountIn(stage).readOnly = true;
      await expect(target(stage)).rejects.toThrow("does not match the pinned proof assignment");
    }
  });

  test.each(
    named({
      "nothing was prepared": (stage) => {
        stage.preparations = [];
      },
      "launches are held": (stage) => {
        only(stage.preparations).active = false;
      },
      "another organization's were": (stage) => {
        only(stage.preparations).organization = "acme";
      },
      "another pool's were": (stage) => {
        only(stage.preparations).workerScopedPool = "other";
      },
      "no pool's were": (stage) => {
        delete only(stage.preparations).workerScopedPool;
      },
      "the workflow isn't registered": (stage) => {
        stage.registrations = [];
      },
      "the input says more than when the machine started": (stage) => {
        Object.assign(stage.input.bound, { added: "since" });
      },
      "the machine isn't the one the workflow asks for": (stage) => {
        assignmentIn(stage).machine.cpus = 2;
      },
    }),
  )("is refused when %s", async (_name, change) => {
    const stage = stageAt("onMountedMachine");
    change(stage);
    await expect(target(stage)).rejects.toThrow("launch assignment no longer matches");
  });
});

describe("a run's call", () => {
  const request = { workflow, step: "onMountedMachine", resource: "machines", module: "workers", function: "getPlacement" };
  const call = async (stage: Stage, changes: Readonly<Record<string, unknown>> = {}) => {
    const t = await replay(stage);
    const answer: unknown = await t.action(proof.call, { ...request, run: stage.run, ...changes });
    return { t, answer };
  };

  test("for its placement is kept with the proof", async () => {
    const stage = stageAt("onMountedMachine");
    const { t, answer } = await call(stage, { args: {} });
    expect(answer).toEqual({ status: "verified" });
    const { worker } = launchIn(stage);
    expect(await storedProof(t)).toMatchObject({
      placement: {
        run: stage.run,
        worker,
        assignmentIdentity: identityIn(stage),
        shareId: reservedShareId,
        region: "nyc2",
        vpcId,
        dropletId: 10,
        verifiedAt: expect.any(Number),
      },
    });
    expect(t.calls.forwarded).toEqual([]);
  });

  test.each([{ function: "remove" }, { module: "filesystems" }])("for anything else goes the usual way (%p)", async (changes) => {
    const stage = stageAt("onMountedMachine");
    const { t, answer } = await call(stage, { ...changes, args: { a: 1 } });
    expect(answer).toBe("forwarded");
    expect(t.calls.forwarded).toEqual([{ ...request, run: stage.run, ...changes, args: { a: 1 } }]);
  });

  test.each([{ workflow: "computeCheck" }, { step: "other" }, { resource: "inputs" }, { args: { worker: OTHER } }, { args: [] }, { args: "x" }, { args: 0 }])(
    "for a placement is refused with %p",
    async (changes) => {
      const { t, answer } = await call(stageAt("onMountedMachine"), changes);
      expect(answer).toMatchObject({ status: "refused" });
      expect(await storedProof(t)).not.toHaveProperty("placement");
    },
  );

  test("for a placement is refused with JSON's null", async () => {
    const nothing: unknown = JSON.parse("null");
    expect((await call(stageAt("onMountedMachine"), { args: nothing })).answer).toMatchObject({ status: "refused" });
  });

  test("for a placement DigitalOcean doesn't confirm fails", async () => {
    const stage = stageAt("onMountedMachine");
    stage.placement.status = "missing";
    await expect(call(stage)).rejects.toThrow();
  });
});

describe("a placement", () => {
  const machine = { status: "found", dropletId: 10, region: "nyc2", vpcId };
  const argumentsOf = (stage: Stage) => ({
    run: stage.run,
    step: stage.step,
    worker: launchIn(stage).worker,
    connection: localConnection,
    assignmentIdentity: identityIn(stage),
    machine,
  });

  test.each([
    ["seedInputs", "seedPlacement"],
    ["onMountedMachine", "placement"],
    ["cleanupInputs", "cleanupPlacement"],
  ] as const)("of %s is kept once, as %s", async (step, receipt) => {
    const stage = stageAt(step);
    for (const each of ["seedPlacement", "placement", "cleanupPlacement"] as const) delete proofIn(stage)[each];
    const t = await replay(stage);
    const verifiedAt = Number(await t.mutation(proof.placed, argumentsOf(stage)));
    expect(await t.mutation(proof.placed, argumentsOf(stage))).toBe(verifiedAt);
    const stored = await storedProof(t);
    expect(stored).toHaveProperty(receipt);
    expect(["seedPlacement", "placement", "cleanupPlacement"].filter((name) => Object.hasOwn(stored, name))).toEqual([receipt]);
  });

  test.each([
    ["another region", { region: "ams3" }],
    ["another network", { vpcId: createdShareId }],
    ["a network that is no id", { vpcId: "x" }],
    ["droplet 0", { dropletId: 0 }],
    ["droplet -1", { dropletId: -1 }],
    ["half a droplet", { dropletId: 1.5 }],
  ] as const)("in %s is refused", async (_name, changes) => {
    const stage = stageAt("onMountedMachine");
    shareIn(stage).vpcIds.push("x");
    await expect((await replay(stage)).mutation(proof.placed, { ...argumentsOf(stage), machine: { ...machine, ...changes } })).rejects.toThrow(
      "does not match the exact share",
    );
  });

  test.each(
    named({
      "there is no proof": (stage) => {
        stage.proofs = [];
      },
      "the proof has no share": (stage) => {
        delete proofIn(stage).share;
      },
      "the proof reserved another share": (stage) => {
        proofIn(stage).reservedShareId = createdShareId;
      },
    }),
  )("is refused when %s", async (_name, change) => {
    const stage = stageAt("onMountedMachine");
    const given = argumentsOf(stage);
    change(stage);
    await expect((await replay(stage)).mutation(proof.placed, given)).rejects.toThrow("does not match the exact share");
  });

  test.each([{ worker: OTHER }, { connection: "other" }, { assignmentIdentity: "other" }])(
    "of another machine than the live one is refused (%p)",
    async (changes) => {
      const stage = stageAt("onMountedMachine");
      await expect((await replay(stage)).mutation(proof.placed, { ...argumentsOf(stage), ...changes })).rejects.toThrow("target changed");
    },
  );

  test.each([{ run: "other" }, { worker: OTHER }, { dropletId: 11 }, { vpcId: createdShareId }, { assignmentIdentity: "other" }])(
    "isn't replaced by one that differs (%p)",
    async (changes) => {
      const stage = stageAt("onMountedMachine");
      const { run, worker, assignmentIdentity } = argumentsOf(stage);
      proofIn(stage).placement = { run, worker, assignmentIdentity, shareId: reservedShareId, region: "nyc2", vpcId, dropletId: 10, verifiedAt: 5, ...changes };
      const t = await replay(stage);
      await expect(t.mutation(proof.placed, argumentsOf(stage))).rejects.toThrow("Proof placement changed");
    },
  );
});

describe("the end of a run", () => {
  const placedAt = (step: Step) => {
    const stage = stageAt(step);
    const receipt = { run: stage.run, worker: launchIn(stage).worker, shareId: reservedShareId, region: "nyc2", vpcId, dropletId: 10, verifiedAt: 1 };
    Object.assign(proofIn(stage), { [{ seedInputs: "seedPlacement", onMountedMachine: "placement", cleanupInputs: "cleanupPlacement" }[step]]: receipt });
    return { stage, receipt };
  };
  const end = async (stage: Stage, endState: string) => {
    const t = await replay(stage);
    await t.mutation(proof.complete, { workflow, run: stage.run, endState });
    return t.calls.completed;
  };

  test.each([
    ["seedInputs", "seeded"],
    ["seedInputs", "partial"],
    ["onMountedMachine", "checked"],
    ["cleanupInputs", "cleaned"],
    ["seedInputs", "failed"],
    ["onMountedMachine", "failed"],
    ["cleanupInputs", "failed"],
  ] as const)("of %s as %s is taken once it was placed", async (step, endState) => {
    const { stage } = placedAt(step);
    expect(await end(stage, endState)).toEqual([{ workflow, run: stage.run, endState }]);
  });

  test("of the seeding is taken though the task was checked before", async () => {
    const { stage } = placedAt("seedInputs");
    const checked = stageAt("cleanupInputs");
    taskIn(stage).stepRuns = taskIn(checked).stepRuns;
    proofIn(stage).placement = Option.getOrThrow(Option.fromUndefinedOr(proofIn(checked).placement));
    expect(await end(stage, "seeded")).toHaveLength(1);
  });

  test("is passed on whole", async () => {
    const { stage } = placedAt("onMountedMachine");
    const whole = {
      workflow,
      run: stage.run,
      endState: "checked",
      fields: { a: 1 },
      files: [{ name: "a", ref: "b" }],
      measurements: { c: 1 },
      note: "n",
      listed: [1],
      others: [2],
    };
    const t = await replay(stage);
    await t.mutation(proof.complete, whole);
    expect(t.calls.completed).toEqual([whole]);
  });

  test("of another workflow isn't looked at", async () => {
    const t = await replay({ ...stageAt("seedInputs"), proofs: [], leases: [] });
    await t.mutation(proof.complete, { workflow: "computeCheck", run: "any", endState: "checked" });
    expect(t.calls.completed).toHaveLength(1);
  });

  test.each(
    named({
      "nobody leased": (stage) => {
        stage.leases = [];
      },
      "has a step the proof doesn't": (stage) => {
        leaseIn(stage).step = "toString";
      },
    }),
  )("that %s is refused", async (_name, change) => {
    const { stage } = placedAt("onMountedMachine");
    change(stage);
    await expect(end(stage, "checked")).rejects.toThrow("Unknown proof run");
  });

  test.each(
    named({
      "with no placement": (stage) => {
        delete proofIn(stage).placement;
      },
      "with another run's placement": (stage) => {
        Object.assign(Option.getOrThrow(Option.fromUndefinedOr(proofIn(stage).placement)), { run: "other" });
      },
      "with another machine's placement": (stage) => {
        Object.assign(Option.getOrThrow(Option.fromUndefinedOr(proofIn(stage).placement)), { worker: OTHER });
      },
      "of a proof that is over": (stage) => {
        proofIn(stage).disabledAt = 1;
      },
    }),
  )("%s is refused", async (_name, change) => {
    const { stage } = placedAt("onMountedMachine");
    change(stage);
    await expect(end(stage, "checked")).rejects.toThrow("no matching placement receipt");
  });

  test("in another step's end state is refused, and a failure needs no placement but a proof that isn't over", async () => {
    await expect(end(placedAt("onMountedMachine").stage, "cleaned")).rejects.toThrow("no matching placement receipt");
    expect(await end(stageAt("onMountedMachine"), "failed")).toHaveLength(1);
    const over = stageAt("onMountedMachine");
    proofIn(over).disabledAt = 1;
    await expect(end(over, "failed")).rejects.toThrow("no matching placement receipt");
  });

  describe("that isn't the proof's", () => {
    const legacy = () => {
      const stage = stageAt("onMountedMachine");
      leaseIn(stage).task = "before the proof";
      const launch = launchIn(stage);
      delete launch.assignment;
      delete launch.receipt;
      launch.state = "running";
      return stage;
    };

    test("is taken from a worker that ran before the upgrade, with or without a proof", async () => {
      expect(await end(legacy(), "checked")).toHaveLength(1);
      expect(await end({ ...legacy(), proofs: [] }, "checked")).toHaveLength(1);
    });

    test.each(
      named({
        "a worker with an assignment": (stage) => {
          launchIn(stage).assignment = assignmentIn(stageAt("onMountedMachine"));
        },
        "a worker with a receipt": (stage) => {
          launchIn(stage).receipt = receiptIn(stageAt("onMountedMachine"));
        },
        "a worker that starts": (stage) => {
          launchIn(stage).state = "starting";
        },
        "another workflow's worker": (stage) => {
          launchIn(stage).workflow = "computeCheck";
        },
        "a worker nobody launched": (stage) => {
          launchIn(stage).worker = OTHER;
        },
        "a person's device": (stage) => {
          leaseIn(stage).device = launchIn(stage).worker;
        },
        "a machine outside the pool": (stage) => {
          launchIn(stage).worker = "other/machine";
          leaseIn(stage).device = "compute:other/machine";
        },
        "another step": (stage) => {
          leaseIn(stage).step = "seedInputs";
        },
      }),
    )("is refused from %s", async (_name, change) => {
      const stage = legacy();
      change(stage);
      await expect(end(stage, "checked")).rejects.toThrow("does not belong to the proof");
    });
  });

  describe("of the cleanup", () => {
    const checkedRun = (stage: Stage) => only(taskIn(stage).stepRuns.filter(({ step }) => step === "onMountedMachine"));

    test.each(
      named({
        "has no checked run": (stage) => {
          taskIn(stage).stepRuns = [];
        },
        "was checked at another step": (stage) => {
          checkedRun(stage).step = "seedInputs";
        },
        "was checked by a run that goes on": (stage) => {
          checkedRun(stage).status = "running";
        },
        "failed": (stage) => {
          checkedRun(stage).endState = "failed";
        },
        "was checked on another machine": (stage) => {
          checkedRun(stage).worker = `compute:${OTHER}`;
        },
      }),
    )("says cleaned after failure when the task %s", async (_name, change) => {
      const { stage } = placedAt("cleanupInputs");
      change(stage);
      await expect(end(structuredClone(stage), "cleaned")).rejects.toThrow("cannot change the proof verdict");
      expect(await end(stage, "cleanedAfterFailure")).toHaveLength(1);
    });

    test("can't call a checked task failed, and needs its task", async () => {
      await expect(end(placedAt("cleanupInputs").stage, "cleanedAfterFailure")).rejects.toThrow("cannot change the proof verdict");
      const { stage } = placedAt("cleanupInputs");
      stage.tasks = [];
      await expect(end(stage, "cleanedAfterFailure")).rejects.toThrow("cannot change the proof verdict");
    });
  });
});

describe("the verdict", () => {
  const verdict = async (stage: Stage) => {
    const t = await replay(stage);
    const answer = await t.mutation(proof.disable, owner);
    return { t, answer, stored: await storedProof(t) };
  };
  const placementIn = (stage: Stage, name: "placement" | "cleanupPlacement") => Option.getOrThrow(Option.fromUndefinedOr(proofIn(stage)[name]));
  const launchOf = (stage: Stage, step: Step) => only(stage.launches.filter((launch) => Option.contains(Option.fromUndefinedOr(launch.step), step)));
  const stepRunOf = (stage: Stage, step: Step) => only(taskIn(stage).stepRuns.filter((run) => run.step === step));
  const platformRunOf = (stage: Stage, step: Step) => only(Object.values(stage.runs).filter((run) => run.step === step));

  test("is verified and cleaned when everything matches, and the input is given back", async () => {
    const stage = stageAt("ended");
    const { t, answer, stored } = await verdict(stage);
    const { worker } = placementIn(stage, "placement");
    expect(answer).toEqual({ disabled: true, verified: true, fixtureCleaned: true, placedWorker: worker });
    expect(stored).toMatchObject({
      verified: true,
      worker: `compute:${worker}`,
      report: only(taskIn(stage).files).ref,
      disabledAt: expect.any(Number),
      fixtureCleanedAt: Option.getOrThrow(Option.fromUndefinedOr(stepRunOf(stage, "cleanupInputs").endedAt)),
    });
    expect(t.calls.unbound).toEqual([{ workflow, resource: "inputs" }]);
    // Asked again, it says the same and does nothing.
    expect(await t.mutation(proof.disable, owner)).toEqual(answer);
    expect(t.calls.unbound).toHaveLength(1);
    expect(await storedProof(t)).toEqual(stored);
  });

  test("is taken from a machine the launcher removed too", async () => {
    const stage = stageAt("ended");
    launchOf(stage, "onMountedMachine").result = "removed";
    expect((await verdict(stage)).answer).toMatchObject({ verified: true });
  });

  const UNCLEANED: Changes = {
    "the task is gone": (stage) => {
      stage.tasks = [];
    },
    "the task is another fixture's": (stage) => {
      taskIn(stage).fields = { ...taskIn(stage).fields, fixture: "other" };
    },
    "the task is another job's": (stage) => {
      taskIn(stage).fields = { ...taskIn(stage).fields, requestedBy: "other" };
    },
    "the cleanup wasn't placed": (stage) => {
      delete proofIn(stage).cleanupPlacement;
    },
    "the cleanup's machine has no assignment": (stage) => {
      delete placementIn(stage, "cleanupPlacement").assignmentIdentity;
    },
    "the cleanup was on another share": (stage) => {
      placementIn(stage, "cleanupPlacement").shareId = createdShareId;
    },
    "the cleanup's run is gone": (stage) => {
      placementIn(stage, "cleanupPlacement").run = "other";
    },
    "the cleanup's run goes on": (stage) => {
      platformRunOf(stage, "cleanupInputs").status = "running";
    },
    "the cleanup's run was another step": (stage) => {
      platformRunOf(stage, "cleanupInputs").step = "seedInputs";
    },
    "the cleanup's run was another task's": (stage) => {
      Object.assign(platformRunOf(stage, "cleanupInputs"), { task: "other" });
    },
    "the cleanup's machine is unknown": (stage) => {
      launchOf(stage, "cleanupInputs").worker = OTHER;
    },
    "the cleanup's machine was assigned something else": (stage) => {
      Object.assign(Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "cleanupInputs").assignment)), { identity: "other" });
    },
    "the task has no cleanup": (stage) => {
      taskIn(stage).stepRuns = taskIn(stage).stepRuns.filter(({ step }) => step !== "cleanupInputs");
    },
    "the task's cleanup was another step": (stage) => {
      stepRunOf(stage, "cleanupInputs").step = "other";
    },
    "the task's cleanup goes on": (stage) => {
      stepRunOf(stage, "cleanupInputs").status = "running";
    },
    "the task's cleanup was on another machine": (stage) => {
      stepRunOf(stage, "cleanupInputs").worker = `compute:${OTHER}`;
    },
    "the task's cleanup says it failed": (stage) => {
      stepRunOf(stage, "cleanupInputs").endState = "cleanedAfterFailure";
    },
    "the task failed though its cleanup says otherwise": (stage) => {
      taskIn(stage).endedAs = "failed";
    },
  };
  test.each(named(UNCLEANED))("is neither verified nor cleaned when %s", async (_name, change) => {
    const stage = stageAt("ended");
    change(stage);
    const { answer, stored } = await verdict(stage);
    expect(answer).toMatchObject({ disabled: true, verified: false, fixtureCleaned: false });
    expect(stored).not.toHaveProperty("fixtureCleanedAt");
  });

  test("of a failed task is cleaned, not verified", async () => {
    const stage = stageAt("ended");
    taskIn(stage).endedAs = "failed";
    stepRunOf(stage, "cleanupInputs").endState = "cleanedAfterFailure";
    expect((await verdict(stage)).answer).toMatchObject({ verified: false, fixtureCleaned: true });
  });

  test.each(
    named({
      "the proof wasn't placed": (stage) => {
        delete proofIn(stage).placement;
      },
      "it was placed on another machine": (stage) => {
        placementIn(stage, "placement").worker = OTHER;
      },
      "its machine has no assignment": (stage) => {
        delete placementIn(stage, "placement").assignmentIdentity;
        delete Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "onMountedMachine").assignment)).identity;
      },
      "its machine was assigned something else": (stage) => {
        placementIn(stage, "placement").assignmentIdentity = "other";
      },
      "it was placed on another share": (stage) => {
        placementIn(stage, "placement").shareId = createdShareId;
      },
      "its run is gone": (stage) => {
        placementIn(stage, "placement").run = "other";
      },
      "its run goes on": (stage) => {
        platformRunOf(stage, "onMountedMachine").status = "running";
      },
      "its run was another step": (stage) => {
        platformRunOf(stage, "onMountedMachine").step = "seedInputs";
      },
      "its run was another task's": (stage) => {
        Object.assign(platformRunOf(stage, "onMountedMachine"), { task: "other" });
      },
      "the task names another machine": (stage) => {
        taskIn(stage).fields = { ...taskIn(stage).fields, machine: OTHER };
      },
      "there is no report": (stage) => {
        taskIn(stage).files = [];
      },
      "the report has another name": (stage) => {
        only(taskIn(stage).files).name = "other.json";
      },
      "its machine is unknown": (stage) => {
        launchOf(stage, "onMountedMachine").worker = OTHER;
      },
      "its machine is another workflow's": (stage) => {
        launchOf(stage, "onMountedMachine").workflow = "computeCheck";
      },
      "its machine is another holder's": (stage) => {
        launchOf(stage, "onMountedMachine").holder = "workflow:computeCheck";
      },
      "its machine was for another step": (stage) => {
        launchOf(stage, "onMountedMachine").step = "other";
      },
      "its machine is another resource": (stage) => {
        launchOf(stage, "onMountedMachine").resource = "other";
      },
      "its machine is on another connection": (stage) => {
        launchOf(stage, "onMountedMachine").connection = "other";
      },
      "its machine is mounted elsewhere": (stage) => {
        Object.assign(Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "onMountedMachine").assignment)), { mount: "other" });
      },
      "its machine has no receipt": (stage) => {
        delete launchOf(stage, "onMountedMachine").receipt;
      },
      "its machine has another pool's receipt": (stage) => {
        Object.assign(Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "onMountedMachine").receipt)), { pool: "other" });
      },
      "its machine has another organization's receipt": (stage) => {
        Object.assign(Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "onMountedMachine").receipt)), { organization: "acme" });
      },
      "its machine still runs": (stage) => {
        launchOf(stage, "onMountedMachine").state = "running";
      },
      "its machine failed": (stage) => {
        launchOf(stage, "onMountedMachine").result = "failed";
      },
      "its machine mounted nothing": (stage) => {
        mountsOf(stage).length = 0;
      },
      "its machine mounted two": (stage) => {
        mountsOf(stage).push(only(mountsOf(stage)));
      },
      "its machine mounted another share": (stage) => {
        only(mountsOf(stage)).filesystem = OTHER;
      },
      "its machine could write": (stage) => {
        only(mountsOf(stage)).readOnly = false;
      },
      "its machine mounted it elsewhere": (stage) => {
        only(mountsOf(stage)).path = "/mnt/other";
      },
      "the write wasn't refused": (stage) => {
        stepRunOf(stage, "onMountedMachine").note = "Known bytes";
      },
      "the check has no note": (stage) => {
        delete stepRunOf(stage, "onMountedMachine").note;
      },
      "the check ran on another machine than the one that was placed": (stage) => {
        stepRunOf(stage, "onMountedMachine").worker = `compute:${OTHER}`;
      },
      "the check goes on": (stage) => {
        stepRunOf(stage, "onMountedMachine").status = "running";
      },
      "the check ended otherwise": (stage) => {
        stepRunOf(stage, "onMountedMachine").endState = "failed";
      },
      "the check was another step": (stage) => {
        stepRunOf(stage, "onMountedMachine").step = "other";
      },
      "the check was on no machine of the pool": (stage) => {
        onOtherWorker(stage, "compute:other/machine");
      },
      "the check has no worker": (stage) => {
        delete stepRunOf(stage, "onMountedMachine").worker;
      },
    }),
  )("is cleaned but not verified when %s", async (_name, change) => {
    const stage = stageAt("ended");
    change(stage);
    expect((await verdict(stage)).answer).toMatchObject({ disabled: true, verified: false, fixtureCleaned: true });
  });
  const mountsOf = (stage: Stage) => Option.getOrThrow(Option.fromUndefinedOr(launchOf(stage, "onMountedMachine").assignment)).machine.filesystems;
  /** Everything names this machine, so that only its pool is wrong. */
  const onOtherWorker = (stage: Stage, device: string) => {
    const name = device.slice("compute:".length);
    stepRunOf(stage, "onMountedMachine").worker = device;
    placementIn(stage, "placement").worker = name;
    launchOf(stage, "onMountedMachine").worker = name;
    taskIn(stage).fields = { ...taskIn(stage).fields, machine: name };
  };

  test("of a proof that never asked for a task says so, and gives nothing back", async () => {
    const stage = stageAt("ended");
    for (const each of ["task", "share", "seedPlacement", "placement", "cleanupPlacement"] as const) delete proofIn(stage)[each];
    withoutBinding(stage, "inputs");
    const { t, answer, stored } = await verdict(stage);
    expect(answer).toMatchObject({ disabled: true, verified: false, fixtureCleaned: false });
    expect(Object.keys(stored).filter((name) => ["report", "worker", "fixtureCleanedAt"].includes(name))).toEqual([]);
    expect(t.calls.unbound).toEqual([]);
  });

  test.each(
    named({
      "the proof has no task": (stage) => {
        delete proofIn(stage).task;
      },
      "its input is on another connection": (stage) => {
        bindingIn(stage, "inputs").connection = "computeDigitalOcean:other";
      },
      "its input is another share": (stage) => {
        bindingIn(stage, "inputs").instance = OTHER;
      },
      "its input has no id": (stage) => {
        delete bindingIn(stage, "inputs").immutableId;
      },
      "its input has another id": (stage) => {
        bindingIn(stage, "inputs").immutableId = createdShareId;
      },
      "its input is another provider's": (stage) => {
        bindingIn(stage, "inputs").provider = "other";
      },
      "its input is no filesystem": (stage) => {
        bindingIn(stage, "inputs").type = "volume";
      },
    }),
  )("isn't given when %s, since the input isn't the proof's to give back", async (_name, change) => {
    const stage = stageAt("ended");
    change(stage);
    const t = await replay(stage);
    await expect(t.mutation(proof.disable, owner)).rejects.toThrow("Proof binding changed");
    expect(await storedProof(t)).not.toHaveProperty("disabledAt");
  });

  test("is for the newest proof's owner only", async () => {
    const t = await replay(stageAt("ended"));
    await expect(t.mutation(proof.disable, { fixture: "other" })).rejects.toThrow("Proof owner changed");
    await expect((await replay({ ...stageAt("ended"), proofs: [] })).mutation(proof.disable, owner)).rejects.toThrow("Proof owner changed");
  });
});

const PLACEMENT_WORKER = `${pool}/prior`;
const TEMPORARY = `${pool}/compute-check-temporary`;
const OTHER_CONNECTION = "computeDigitalOcean:other";
const planned = { ...identity, ownership: "planned", placementWorker: PLACEMENT_WORKER, binding: { ...plan.binding, instance: TEMPORARY } };
const reservedRow = {
  fixture: owner.fixture,
  filesystem: share,
  providerName: "jive-jive-compute-test-data",
  account: "team",
  connection,
  job: plan.job,
  region: "nyc2",
  ownership: "reserved" as const,
  reservedShareId,
};
const { reservedShareId: _, ...unreserved } = reservedRow;
const plannedRow = {
  ...unreserved,
  filesystem: TEMPORARY,
  providerName: "jive-jive-compute-test-compute-check-temporary",
  ownership: "planned" as const,
  placementWorker: PLACEMENT_WORKER,
};
const creation = { status: "created" as const, shareId: createdShareId, region: "nyc2" };
/** A machine of computeCheck that ran and is gone, which tells where the pool's machines are placed. */
const priorLaunch = {
  worker: PLACEMENT_WORKER,
  workflow: "computeCheck",
  resource: "machines",
  holder: "workflow:computeCheck",
  connection: localConnection,
  state: "ended" as const,
  result: "succeeded",
  startedAt: 1,
  deadline: 100,
  endedAt: 2,
};
/** The organization with its pool bound and these proofs, before any run. */
const before = (...proofs: Stage["proofs"]): Stage => {
  const stage = stageAt("seedInputs");
  withoutBinding(stage, "inputs");
  return { ...stage, proofs, launches: [], leases: [], tasks: [], runs: {} };
};
const assignment = () => {
  const { identity: _identity, ...rest } = structuredClone(assignmentIn(stageAt("seedInputs")));
  return { ...rest, machine: { ...rest.machine, filesystems: Array.empty<{ filesystem: string; path: string }>() } };
};
const receipt = () => structuredClone(receiptIn(stageAt("seedInputs")));

const POOL: Changes = {
  "no pool": (stage) => {
    withoutBinding(stage, "machines");
  },
  "an input as well": (stage) => {
    stage.bindings.push({ ...bindingIn(stage, "machines"), resource: "inputs" });
  },
  "another resource as well": (stage) => {
    stage.bindings.push({ ...bindingIn(stage, "machines"), resource: "other" });
  },
  "something else than its machines": (stage) => {
    bindingIn(stage, "machines").resource = "inputs";
  },
  "another provider's": (stage) => {
    bindingIn(stage, "machines").provider = "other";
  },
  "no pool of workers": (stage) => {
    bindingIn(stage, "machines").type = "filesystem";
  },
  "one on another connection": (stage) => {
    bindingIn(stage, "machines").connection = OTHER_CONNECTION;
  },
  "another pool": (stage) => {
    bindingIn(stage, "machines").instance = "other";
  },
};

describe("a proof begins", () => {
  test("with its share reserved, and answers the same receipt to the same request", async () => {
    const t = await replay(before());
    const id: unknown = await t.mutation(proof.begin, plan);
    expect(await t.mutation(proof.begin, plan)).toBe(id);
    expect(await t.run((ctx) => ctx.db.query("computeProofs").withIndex("by_creation_time").take(256))).toMatchObject([reservedRow]);
    expect(Object.keys(await storedProof(t)).sort()).toEqual(["_creationTime", "_id", ...Object.keys(reservedRow)].sort());
  });

  test("with a share it may make once", async () => {
    const t = await replay(before());
    await t.mutation(proof.begin, planned);
    expect(await storedProof(t)).toMatchObject(plannedRow);
    expect(await storedProof(t)).not.toHaveProperty("reservedShareId");
  });

  test("after one that was cleaned up", async () => {
    const t = await replay(before({ ...reservedRow, fixture: "earlier", cleanedAt: 1 }));
    await t.mutation(proof.begin, plan);
    expect(await t.run((ctx) => ctx.db.query("computeProofs").withIndex("by_creation_time").take(256))).toHaveLength(2);
  });

  test.each([
    ["a region that is none", { region: "NYC" }],
    ["a region with more", { region: "nyc2/x" }],
    ["another connection", { binding: { ...plan.binding, connection: OTHER_CONNECTION } }],
    ["a fixture that is none", { fixture: "proof-1" }],
    ["a job that is none", { job: "42" }],
    ["a share outside the pool", { binding: { ...plan.binding, instance: "other/data" } }],
    ["a share in another pool with as long a name", { binding: { ...plan.binding, instance: `${"x".repeat(pool.length)}/data` } }],
    ["a share with a name no share has", { binding: { ...plan.binding, instance: `${pool}/Data` } }],
    ["a share with no name", { binding: { ...plan.binding, instance: `${pool}/` } }],
  ] as const)("never with %s", async (_name, changes) => {
    await expect((await replay(before())).mutation(proof.begin, { ...plan, ...changes })).rejects.toThrow("Invalid proof identity");
  });

  const { placementWorker: _worker, ...noWorker } = planned;
  test.each([
    ["under another name", { ...planned, binding: plan.binding }],
    ["with no worker to be placed by", noWorker],
    ["with a worker outside the pool", { ...planned, placementWorker: "other/x" }],
    ["that was reserved", { ...planned, reservedShareId }],
  ] as const)("never with a share to make %s", async (_name, request) => {
    await expect((await replay(before())).mutation(proof.begin, request)).rejects.toThrow("Invalid temporary share");
  });

  const { reservedShareId: _share, ...noShare } = plan;
  test.each([
    ["that has no id", noShare],
    ["whose id is none", { ...plan, reservedShareId: "x" }],
    ["whose id is only as long", { ...plan, reservedShareId: "x".repeat(reservedShareId.length) }],
    ["whose id has more", { ...plan, reservedShareId: `${reservedShareId}\n` }],
    ["and a worker to be placed by", { ...plan, placementWorker: PLACEMENT_WORKER }],
  ] as const)("never with a reserved share %s", async (_name, request) => {
    await expect((await replay(before())).mutation(proof.begin, request)).rejects.toThrow("Missing exact reserved share");
  });

  test.each([
    ["another fixture's", { fixture: "proof-other" }],
    ["another job's", { job: "43-1" }],
    ["on another share", { filesystem: OTHER }],
    ["with a share to make", { ownership: "planned" as const }],
    ["in another region", { region: "ams3" }],
    ["with a worker to be placed by", { placementWorker: PLACEMENT_WORKER }],
    ["with another id reserved", { reservedShareId: createdShareId }],
    ["on another account", { account: "other" }],
    ["that is over", { disabledAt: 1 }],
    ["that has its task", { task: "task" }],
  ] as const)("never over one %s that isn't cleaned up", async (_name, changes) => {
    const t = await replay(before({ ...reservedRow, ...changes }));
    await expect(t.mutation(proof.begin, plan)).rejects.toThrow("Reconcile the previous proof before");
  });

  test.each([
    { line: 1, step: 0 },
    { line: 0, step: 1 },
  ])("never while its queue has work (%p)", async ({ line, step }) => {
    await expect((await replay({ ...before(), counts: { lines: [{ tasks: line }], steps: [{ tasks: step }] } })).mutation(proof.begin, plan)).rejects.toThrow(
      "previous proof queue",
    );
  });

  test.each(named(POOL))("never with %s bound", async (_name, change) => {
    const stage = before();
    change(stage);
    await expect((await replay(stage)).mutation(proof.begin, plan)).rejects.toThrow("only its declared worker pool");
  });
});

describe("the one share a proof may make", () => {
  const armed = async (row: Stage["proofs"][number], launch: Stage["launches"][number] = priorLaunch, change: Change = () => {}) => {
    const stage = { ...before(row), launches: [launch] };
    change(stage);
    const t = await replay(stage);
    await t.mutation(proof.arm, owner);
    return t;
  };

  test("is armed once its region is known, whether the machine that tells it has an assignment or not", async () => {
    for (const launch of [priorLaunch, { ...priorLaunch, assignment: assignment(), receipt: receipt() }]) {
      expect(await storedProof(await armed(plannedRow, launch))).toMatchObject({
        allocationAttempted: true,
        armedAt: expect.any(Number),
        ownership: "ambiguous",
      });
    }
  });

  test.each([
    ["no worker was named", { ...unreserved, ownership: "planned" as const }],
    ["it is another fixture's", { ...plannedRow, fixture: "other" }],
    ["it is over", { ...plannedRow, disabledAt: 1 }],
    ["its share is reserved", { ...plannedRow, ownership: "reserved" as const }],
  ] as const)("isn't armed when %s", async (_name, row) => {
    await expect(armed(row)).rejects.toThrow("No temporary proof");
  });

  test("isn't armed without a proof, or after any proof made one", async () => {
    await expect((await replay(before())).mutation(proof.arm, owner)).rejects.toThrow("No temporary proof");
    const spent = { ...plannedRow, fixture: "earlier", cleanedAt: 1, allocationAttempted: true };
    await expect((await replay({ ...before(spent, plannedRow), launches: [priorLaunch] })).mutation(proof.arm, owner)).rejects.toThrow("already attempted");
  });

  test.each(named(POOL))("isn't armed with %s bound", async (_name, change) => {
    await expect(armed(plannedRow, priorLaunch, change)).rejects.toThrow("only its declared worker pool");
  });

  test.each([
    ["is unknown", { worker: OTHER }],
    ["is another workflow's", { workflow }],
    ["is another resource", { resource: "other" }],
    ["is another holder's", { holder: "other" }],
    ["still runs", { state: "running" as const }],
    ["failed", { result: "failed" }],
    ["is on another connection", { connection: "other" }],
  ] as const)("isn't armed when the machine that tells its region %s", async (_name, changes) => {
    await expect(armed(plannedRow, { ...priorLaunch, ...changes })).rejects.toThrow("mountless worker");
  });

  test("isn't armed by a machine that mounted something, or whose receipt has no assignment", async () => {
    const mounted = { ...assignment(), machine: { ...assignment().machine, filesystems: [{ filesystem: share, path: "/mnt" }] } };
    for (const more of [{ assignment: mounted }, { assignment: { ...assignment(), mount: "other" } }, { receipt: receipt() }]) {
      await expect(armed(plannedRow, { ...priorLaunch, ...more })).rejects.toThrow("mountless worker");
    }
  });

  test("isn't armed on another connection than the pool's", async () => {
    await expect(armed({ ...plannedRow, connection: OTHER_CONNECTION })).rejects.toThrow("mountless worker");
    await expect(armed({ ...plannedRow, connection: OTHER_CONNECTION }, { ...priorLaunch, connection: "other" })).rejects.toThrow("mountless worker");
  });

  const ARMED = { ...plannedRow, ownership: "ambiguous" as const, allocationAttempted: true, armedAt: 1 };
  const allocate = async (row: Stage["proofs"][number], changes: Readonly<Record<string, unknown>> = {}) => {
    const t = await replay(before(row));
    expect(await t.mutation(proof.allocated, { ...owner, creation: { ...creation, ...changes } })).toBe(createdShareId);
    return await storedProof(t);
  };

  test("is owned once DigitalOcean's answer is kept, and keeps its first answer", async () => {
    expect(await allocate(ARMED)).toMatchObject({ ownership: "owned", creation, createdAt: expect.any(Number) });
    expect(await allocate({ ...ARMED, ownership: "owned", creation, createdAt: 5 })).toMatchObject({ createdAt: 5 });
  });

  test.each([
    ["wasn't armed", { ...plannedRow, ownership: "ambiguous" as const, armedAt: 1 }, {}],
    ["has no time it was armed", { ...plannedRow, ownership: "ambiguous" as const, allocationAttempted: true }, {}],
    ["is another fixture's", { ...ARMED, fixture: "other" }, {}],
    ["was cleaned up", { ...ARMED, cleanedAt: 1 }, {}],
    ["is only planned", { ...ARMED, ownership: "planned" as const }, {}],
    ["has no id", ARMED, { shareId: "x" }],
    ["is in another region", ARMED, { region: "ams3" }],
    ["was another one before", { ...ARMED, ownership: "owned" as const, creation: { ...creation, shareId: reservedShareId } }, {}],
  ] as const)("isn't owned when it %s", async (_name, row, changes) => {
    await expect(allocate(row, changes)).rejects.toThrow("Share identity changed");
  });
});

describe("where the pool's machines are placed", () => {
  const prior = async (launch: Stage["launches"][number]): Promise<unknown> => (await replay({ ...before(), launches: [launch] })).query(proof.prior, {});
  const nothing: unknown = JSON.parse("null");

  test("is told by the last machine that ran without storage", async () => {
    expect(await prior(priorLaunch)).toEqual({ worker: PLACEMENT_WORKER, legacy: true });
    expect(await prior({ ...priorLaunch, assignment: assignment(), receipt: receipt() })).toEqual({ worker: PLACEMENT_WORKER, legacy: false });
    const t = await replay({ ...before(), launches: [{ ...priorLaunch, worker: `${pool}/first` }, priorLaunch] });
    expect(await t.query(proof.prior, {})).toMatchObject({ worker: PLACEMENT_WORKER });
  });

  test.each([
    ["is on another connection", { connection: "other" }],
    ["is another holder's", { holder: "other" }],
    ["is another resource", { resource: "other" }],
    ["failed", { result: "failed" }],
    ["has a cleanup nobody confirmed", { cleanupUnconfirmed: true }],
    ["is outside the pool", { worker: "other/x" }],
    ["still runs", { state: "running" as const }],
    ["is the proof's own", { workflow }],
  ] as const)("isn't told by one that %s", async (_name, changes) => {
    expect(await prior({ ...priorLaunch, ...changes })).toEqual(nothing);
  });

  test("isn't told by one with half its records, another mount, storage, or somebody else's receipt", async () => {
    const mounted = { ...assignment(), machine: { ...assignment().machine, filesystems: [{ filesystem: share, path: "/mnt" }] } };
    for (const more of [
      { assignment: assignment() },
      { receipt: receipt() },
      { assignment: { ...assignment(), mount: "other" }, receipt: receipt() },
      { assignment: mounted, receipt: receipt() },
      { assignment: assignment(), receipt: { ...receipt(), pool: "other" } },
      { assignment: assignment(), receipt: { ...receipt(), organization: "acme" } },
    ])
      expect(await prior({ ...priorLaunch, ...more })).toEqual(nothing);
  });

  test("isn't told when nothing ran", async () => {
    expect(await (await replay(before())).query(proof.prior, {})).toEqual(nothing);
  });
});

describe("a proof's request", () => {
  const owned = { ...plannedRow, ownership: "owned" as const, creation, allocationAttempted: true, armedAt: 1 };
  const ownShare = { ...submission.share, shareId: createdShareId };

  test("binds the exact share and makes one task, for a reserved share and for one it made", async () => {
    for (const { row, share: given } of [
      { row: reservedRow, share: submission.share },
      { row: owned, share: ownShare },
    ]) {
      const t = await replay(before(row));
      expect(await t.mutation(proof.submit, { ...owner, share: given })).toBe(NEW_TASK);
      expect(t.calls.bound).toEqual([{ workflow, resource: "inputs", connection, instance: row.filesystem, immutableId: given.shareId }]);
      expect(t.calls.created).toEqual([{ workflow, event: "request", fields: { fixture: owner.fixture, requestedBy: plan.job } }]);
      expect(await storedProof(t)).toMatchObject({ task: NEW_TASK, share: given });
      expect(await t.mutation(proof.submit, { ...owner, share: { ...given, vpcIds: [vpcId, vpcId] } })).toBe(NEW_TASK);
      expect(t.calls.created).toHaveLength(1);
    }
  });

  test.each([
    ["is only planned", plannedRow],
    ["may have made a share", { ...plannedRow, ownership: "ambiguous" as const }],
    ["is another fixture's", { ...reservedRow, fixture: "other" }],
    ["is over", { ...reservedRow, disabledAt: 1 }],
    ["is on another connection", { ...reservedRow, connection: OTHER_CONNECTION }],
  ] as const)("is refused when the proof %s", async (_name, row) => {
    await expect((await replay(before(row))).mutation(proof.submit, submission)).rejects.toThrow("Proof is not active");
  });

  test("is refused without a proof", async () => {
    await expect((await replay(before())).mutation(proof.submit, submission)).rejects.toThrow("Proof is not active");
  });

  test.each([
    ["another share", { shareId: createdShareId }],
    ["another region", { region: "ams3" }],
    ["no network", { vpcIds: [] }],
    ["a network that is none", { vpcIds: [vpcId, "x"] }],
  ] as const)("is refused with %s", async (_name, changes) => {
    await expect(
      (await replay(before(reservedRow))).mutation(proof.submit, {
        ...owner,
        share: { ...submission.share, ...changes, vpcIds: [...("vpcIds" in changes ? changes.vpcIds : [vpcId])] },
      }),
    ).rejects.toThrow("does not match the proof");
  });

  test("is refused for a share the proof can't name: one from before the exact answers", async () => {
    const legacy = {
      status: "ready" as const,
      resource: { id: createdShareId, pool, name: "data", region: "nyc2", sizeGib: 50 as const, state: "ready" as const },
    };
    await expect((await replay(before({ ...owned, creation: legacy }))).mutation(proof.submit, { ...owner, share: ownShare })).rejects.toThrow(
      "does not match the proof",
    );
  });

  test("asked again is refused when the share isn't the one it was bound to", async () => {
    const asked = { ...reservedRow, task: "task" };
    for (const kept of [
      { ...submission.share, vpcIds: [createdShareId] },
      { ...submission.share, shareId: createdShareId },
    ]) {
      await expect((await replay(before({ ...asked, share: kept }))).mutation(proof.submit, submission)).rejects.toThrow("ready share changed");
    }
    await expect((await replay(before(asked))).mutation(proof.submit, submission)).rejects.toThrow("ready share changed");
  });

  test.each(named(POOL))("is refused with %s bound", async (_name, change) => {
    const stage = before(reservedRow);
    change(stage);
    await expect((await replay(stage)).mutation(proof.submit, submission)).rejects.toThrow("only its declared worker pool");
  });

  test("is taken back when the organization doesn't keep the exact share", async () => {
    for (const stores of [
      () => [],
      ({ immutableId: _id, ...binding }: Stage["bindings"][number]) => [binding],
      (binding: Stage["bindings"][number]) => [{ ...binding, immutableId: createdShareId }],
    ]) {
      const t = await replay(before(reservedRow), { stores });
      await expect(t.mutation(proof.submit, submission)).rejects.toThrow("did not persist the exact filesystem binding");
      expect(await storedProof(t)).not.toHaveProperty("task");
    }
  });
});

describe("the end of a proof", () => {
  const over = { ...plannedRow, ownership: "owned" as const, creation, allocationAttempted: true, armedAt: 1, disabledAt: 2 };
  const run = { ...priorLaunch, worker: OTHER, workflow, holder: `workflow:${workflow}` };

  test("asks for its own share's removal once", async () => {
    const t = await replay(before(over));
    const at: unknown = await t.mutation(proof.removing, { ...owner, shareId: createdShareId });
    expect(await storedProof(t)).toMatchObject({ removalRequestedAt: at });
    expect(await (await replay(before({ ...over, removalRequestedAt: 7 }))).mutation(proof.removing, { ...owner, shareId: createdShareId })).toBe(7);
  });

  test.each([
    ["another fixture's", { ...over, fixture: "other" }, createdShareId],
    ["one that isn't over", { ...plannedRow, ownership: "owned" as const, creation }, createdShareId],
    ["one that was cleaned up", { ...over, cleanedAt: 3 }, createdShareId],
    ["a share it doesn't own", { ...over, ownership: "ambiguous" as const }, createdShareId],
    ["a reserved share", { ...reservedRow, disabledAt: 2 }, reservedShareId],
    ["another share", over, reservedShareId],
  ] as const)("never asks for the removal of %s", async (_name, row, shareId) => {
    await expect((await replay(before(row))).mutation(proof.removing, { ...owner, shareId })).rejects.toThrow("exact removal identity");
  });

  test("waits for its machines, and only for its own", async () => {
    await expect((await replay(before())).mutation(proof.removing, { ...owner, shareId: createdShareId })).rejects.toThrow("exact removal identity");
    for (const state of ["starting", "running"] as const) {
      const live = { ...before({ ...over, removalRequestedAt: 3 }), launches: [{ ...run, state }] };
      await expect((await replay({ ...live, proofs: [over] })).mutation(proof.removing, { ...owner, shareId: createdShareId })).rejects.toThrow(
        "still has an active worker",
      );
      await expect((await replay(live)).mutation(proof.finish, { ...owner, removed })).rejects.toThrow("still has an active worker");
      const elsewhere = { ...live, launches: [{ ...run, state, workflow: "computeCheck" }] };
      await (await replay(elsewhere)).mutation(proof.finish, { ...owner, removed });
    }
  });

  const removed = { shareId: createdShareId, status: "missing" };
  const requested = { ...over, removalRequestedAt: 3 };
  const kept = { ...reservedRow, disabledAt: 2 };
  const placement = { run: "run", worker: OTHER, shareId: reservedShareId, region: "nyc2", vpcId, dropletId: 10, verifiedAt: 1 };
  const drained = { worker: OTHER, machineRemovedAt: 9 };

  test("is kept with what was removed, and once", async () => {
    const t = await replay(before(requested));
    await t.mutation(proof.finish, { ...owner, removed });
    const finished = await storedProof(t);
    expect(finished).toMatchObject({ cleanedAt: expect.any(Number), deletedAt: Option.getOrThrow(Option.fromUndefinedOr(finished.cleanedAt)) });
    // Its own share goes with everything in it, so nobody has to say that its files are gone.
    const used = await replay(before({ ...requested, task: "task" }));
    await used.mutation(proof.finish, { ...owner, removed });
    expect(await storedProof(used)).toHaveProperty("cleanedAt");
    const again = await replay(before({ ...requested, cleanedAt: 5, deletedAt: 5 }));
    await again.mutation(proof.finish, { ...owner, removed });
    expect(await storedProof(again)).toMatchObject({ cleanedAt: 5, deletedAt: 5 });
  });

  test("of a reserved share keeps the share, and its machine's end", async () => {
    const t = await replay(before({ ...kept, task: "task", fixtureCleanedAt: 4, placement }));
    await t.mutation(proof.finish, { ...owner, preserved: reservedShareId, drained });
    const stored = await storedProof(t);
    expect(stored).toMatchObject({ workerRemovedAt: 9, cleanedAt: expect.any(Number) });
    expect(stored).not.toHaveProperty("deletedAt");
    // One that never asked for a task has nothing to clean.
    const unused = await replay(before(kept));
    await unused.mutation(proof.finish, owner);
    expect(await storedProof(unused)).toHaveProperty("cleanedAt");
    expect(await storedProof(unused)).not.toHaveProperty("workerRemovedAt");
  });

  test.each([
    ["of another fixture", { ...requested, fixture: "other" }, { removed }, "Disable this proof first"],
    ["that isn't over", { ...plannedRow, ownership: "planned" as const }, {}, "Disable this proof first"],
    ["with a share it may have made", { ...requested, ownership: "ambiguous" as const }, { removed }, "exact removal"],
    ["with a share nobody asked to remove", over, { removed }, "exact removal"],
    ["with no word on its share", requested, {}, "exact removal"],
    ["with another share removed", requested, { removed: { ...removed, shareId: reservedShareId } }, "exact removal"],
    ["with a share removed that it never made", kept, { removed }, "exact removal"],
    ["with no word on the reserved share", { ...kept, task: "task", fixtureCleanedAt: 4 }, {}, "reservation cleanup"],
    ["with its files still there", { ...kept, task: "task" }, { preserved: reservedShareId }, "reservation cleanup"],
    ["with another share kept", kept, { preserved: createdShareId }, "reservation cleanup"],
    ["with its own share kept", { ...requested, reservedShareId }, { removed, preserved: reservedShareId }, "reservation cleanup"],
    ["with no word on its machine", { ...kept, placement }, {}, "worker cleanup"],
    ["with another machine removed", { ...kept, placement }, { drained: { ...drained, worker: PLACEMENT_WORKER } }, "worker cleanup"],
    ["with a machine removed at no time", { ...kept, placement }, { drained: { ...drained, machineRemovedAt: 0 } }, "worker cleanup"],
    ["with a machine removed at half a time", { ...kept, placement }, { drained: { ...drained, machineRemovedAt: 1.5 } }, "worker cleanup"],
    ["with a machine removed that it never had", kept, { drained }, "worker cleanup"],
  ] as const)("is refused %s", async (_name, row, changes, reason) => {
    const t = await replay(before(row));
    await expect(t.mutation(proof.finish, { ...owner, ...changes })).rejects.toThrow(reason);
    expect(await storedProof(t)).not.toHaveProperty("cleanedAt");
  });

  test("is refused without a proof", async () => {
    await expect((await replay(before())).mutation(proof.finish, owner)).rejects.toThrow("Disable this proof first");
  });
});

test("the pool's machines are listed while they start and run, all of them or the proof's", async () => {
  const live = { ...priorLaunch, deadline: 7 };
  const launches = [
    { ...live, worker: `${pool}/a`, state: "starting" as const },
    { ...live, worker: `${pool}/b`, state: "running" as const, workflow, holder: `workflow:${workflow}` },
    { ...live, worker: `${pool}/c` },
    { ...live, worker: "other/d", state: "running" as const },
  ];
  const t = await replay({ ...before(), launches });
  const a = { worker: `${pool}/a`, workflow: "computeCheck", state: "starting", deadline: 7 };
  const b = { worker: `${pool}/b`, workflow, state: "running", deadline: 7 };
  expect(await t.query(proof.active, { proofOnly: false })).toEqual([a, b]);
  expect(await t.query(proof.active, { proofOnly: true })).toEqual([b]);
});
