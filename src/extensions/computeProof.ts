import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  type GenericMutationCtx,
  type GenericQueryCtx,
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type FunctionReturnType,
  type MutationBuilder,
  type QueryBuilder,
  componentsGeneric,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { computeTakeAllowed } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { Array, Equal, Option, Predicate, Record, Schema, Struct } from "effect";
import manifest from "../../package.json";
import { computeScope } from "./computeScope";
import { workflows } from "./installedWorkflows";
import { platformOf } from "./platform";
import { connectors } from "./installed";
import { maybePoolConnectionOf } from "./proofPool";
import { internalReference } from "./references";
import { filesystemCreation, readyProofShare } from "./extraTables";
import type schema from "./schema";

type Model = DataModelFromSchemaDefinition<typeof schema>;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric;
type Reader = Pick<GenericQueryCtx<Model>, "db">;
type Platform = Pick<GenericQueryCtx<Model>, "runQuery">;

// The proof installation may supply only the inputs binding on the manifest worker connection.
const workflow = "computeMountCheck";
const holder = "workflow:" + workflow;
const pool = computeScope.workerScopedPool;
const temporaryFilesystem = pool + "/compute-check-temporary";
const mountPath = "/mnt/compute-check";
const installation = manifest.jive.organization;
const maybeConnection = maybePoolConnectionOf(installation, { workflow, pool }, connectors);
const isPoolConnection = (connection: string) => Option.contains(maybeConnection, connection);

type Task = FunctionReturnType<ComponentApi["tasks"]["get"]>;
const bind = internalReference<"mutation">("workflows:bindResource");
const unbind = internalReference<"mutation">("workflows:unbindResource");
const create = makeFunctionReference<"mutation", { workflow: string; event: string; fields: { fixture: string; requestedBy: string } }, string>(
  "workflows:createTask",
);
const taskReference = makeFunctionReference<"query", { workflow: string; task: string }, Task>("workflows:task");
const counts = makeFunctionReference<"query", { workflow: string }, FunctionReturnType<ComponentApi["workflows"]["counts"]>>("workflows:counts");
const resourceOfRun = internalReference<"query">("workflows:resourceOfRun");
const regularResourceCall = internalReference<"action">("workflows:callResource");
const regularComplete = internalReference<"mutation">("workflows:complete");
const platform = platformOf(workflow);
const maybeProofDefinition = Array.findFirst(workflows, (definition) => definition.name === workflow);

const owner = { fixture: v.string() };
const providerId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeProviderId = (id: string) => id.length === 36 && providerId.test(id);
const proofWorker = new RegExp("^" + pool + "/[a-z0-9-]{1,40}$");
const DEVICE = "compute:";
const maybeProofWorkerOf = (device: string) =>
  Option.filter(device.startsWith(DEVICE) ? Option.some(device.slice(DEVICE.length)) : Option.none(), (worker) => proofWorker.test(worker));
const proofStep = v.union(v.literal("seedInputs"), v.literal("onMountedMachine"), v.literal("cleanupInputs"));
const steps = {
  seedInputs: { receipt: "seedPlacement", ends: ["seeded", "partial"], readOnly: false },
  onMountedMachine: { receipt: "placement", ends: ["checked"], readOnly: true },
  cleanupInputs: { receipt: "cleanupPlacement", ends: ["cleaned", "cleanedAfterFailure"], readOnly: false },
} as const;
type ProofStep = Infer<typeof proofStep>;
const isProofStep = (step: string): step is ProofStep => Object.hasOwn(steps, step);
const placementRequest = { run: v.string(), step: proofStep };
const foundMachine = v.object({ status: v.literal("found"), dropletId: v.number(), region: v.string(), vpcId: v.string() });
const placementTargetRef = makeFunctionReference<
  "query",
  { run: string; step: ProofStep },
  { connection: string; worker: string; id: string; assignmentIdentity: string; caller: { organization: string; holder: string } }
>("computeProof:placementTarget");
const persistPlacement = internalReference<"mutation">("computeProof:placed");

/** The function of jive-connector-digitalocean's component this module calls. */
interface DigitalOceanComponent {
  workers: {
    getPlacement: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: { organization: string; holder: string }; id: string; worker: string },
      Infer<typeof foundMachine> | { status: "missing" } | { status: "refused"; reason: string }
    >;
  };
}
// Convex types a component's functions only in the generated API. One that isn't there fails when it is called.
const isDigitalOceanComponent = (component: unknown): component is DigitalOceanComponent => Predicate.isNotNullish(component);
const digitalOceanMount = "computeDigitalOcean";
const digitalOcean = Option.getOrThrow(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[digitalOceanMount]), isDigitalOceanComponent));

type ProofRow = Model["computeProofs"]["document"];
/** A proof as it is stored, with an Option for each part it doesn't have yet. */
const proofOf = (row: ProofRow) => ({
  id: row._id,
  fixture: row.fixture,
  filesystem: row.filesystem,
  account: row.account,
  connection: row.connection,
  job: row.job,
  region: row.region,
  ownership: row.ownership,
  maybePlacementWorker: Option.fromUndefinedOr(row.placementWorker),
  maybeCreation: Option.fromUndefinedOr(row.creation),
  maybeReservedShareId: Option.fromUndefinedOr(row.reservedShareId),
  maybeShare: Option.fromUndefinedOr(row.share),
  /** Where each step's machine was placed. */
  maybePlacements: {
    seedInputs: Option.fromUndefinedOr(row.seedPlacement),
    onMountedMachine: Option.fromUndefinedOr(row.placement),
    cleanupInputs: Option.fromUndefinedOr(row.cleanupPlacement),
  },
  allocationAttempted: Option.contains(Option.fromUndefinedOr(row.allocationAttempted), true),
  maybeArmedAt: Option.fromUndefinedOr(row.armedAt),
  maybeRemovalRequestedAt: Option.fromUndefinedOr(row.removalRequestedAt),
  maybeFixtureCleanedAt: Option.fromUndefinedOr(row.fixtureCleanedAt),
  maybeTask: Option.fromUndefinedOr(row.task),
  verified: Option.contains(Option.fromUndefinedOr(row.verified), true),
  maybeDisabledAt: Option.fromUndefinedOr(row.disabledAt),
  maybeCleanedAt: Option.fromUndefinedOr(row.cleanedAt),
});
type Proof = ReturnType<typeof proofOf>;

type LaunchRow = Model["computeLaunches"]["document"];
/** A machine the launcher started, with an Option for each part it may lack. */
const launchOf = (row: LaunchRow) => ({
  worker: row.worker,
  holder: row.holder,
  connection: row.connection,
  state: row.state,
  deadline: row.deadline,
  maybeWorkflow: Option.fromNullOr(row.workflow),
  maybeResource: Option.fromNullOr(row.resource),
  maybeStep: Option.fromUndefinedOr(row.step),
  maybeResult: Option.fromUndefinedOr(row.result),
  cleanupUnconfirmed: Option.contains(Option.fromUndefinedOr(row.cleanupUnconfirmed), true),
  maybeAssignment: Option.map(Option.fromUndefinedOr(row.assignment), ({ mount, machine, ...assignment }) => ({
    mount,
    filesystems: machine.filesystems,
    maybeIdentity: Option.fromUndefinedOr(assignment.identity),
  })),
  maybeReceipt: Option.fromUndefinedOr(row.receipt),
});
type Launch = ReturnType<typeof launchOf>;

const maybeLatestProof = (ctx: Reader) =>
  ctx.db
    .query("computeProofs")
    .withIndex("by_creation_time")
    .order("desc")
    .first()
    .then((row) => Option.map(Option.fromNullOr(row), proofOf));
const maybeLaunchOf = (ctx: Reader, worker: string) =>
  ctx.db
    .query("computeLaunches")
    .withIndex("by_worker", (q) => q.eq("worker", worker))
    .unique()
    .then((row) => Option.map(Option.fromNullOr(row), launchOf));
const maybeLeaseOf = (ctx: Reader, run: string) =>
  ctx.db
    .query("workerRuns")
    .withIndex("by_run", (q) => q.eq("run", run))
    .unique()
    .then(Option.fromNullOr);
const maybeBindingOf = (ctx: Reader, resource: string) =>
  ctx.db
    .query("resourceBindings")
    .withIndex("by_workflow_resource", (q) => q.eq("workflow", workflow).eq("resource", resource))
    .unique()
    .then(Option.fromNullOr);
const maybeTaskOf = (ctx: Platform, task: string) => ctx.runQuery(taskReference, { workflow, task }).then(Option.fromNullOr);
const maybeRunOf = (ctx: Platform, run: string) => ctx.runQuery(platform.worker.runOf, { run }).then(Option.fromNullOr);

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
/** Whether a task's `name` field says exactly `value`. The platform keeps the fields as they came. */
const hasField = ({ fields }: { readonly fields: unknown }, name: string, value: string) =>
  Option.contains(Option.flatMap(decodeFields(fields), Record.get(name)), value);

/** The id of the share the proof owns or reserved. A share it may have made, without DigitalOcean's answer, has none. */
const maybeShareIdOf = (proof: Proof) =>
  proof.ownership === "reserved"
    ? proof.maybeReservedShareId
    : Option.flatMap(proof.maybeCreation, (creation) => (creation.status === "created" ? Option.some(creation.shareId) : Option.none()));

const isOurReceipt = (launch: Launch) => Option.exists(launch.maybeReceipt, (receipt) => receipt.pool === pool && receipt.organization === installation.name);
/** Whether the machine's assignment mounts the proof's filesystem, nothing else, and with this access. */
const mountsOnlyProof = (launch: Launch, proof: Proof, readOnly: boolean) =>
  Option.exists(
    launch.maybeAssignment,
    ({ mount, filesystems }) =>
      mount + ":" + launch.connection === proof.connection &&
      filesystems.length === 1 &&
      filesystems.every(
        (filesystem) =>
          filesystem.filesystem === proof.filesystem &&
          filesystem.path === mountPath &&
          Option.contains(Option.fromUndefinedOr(filesystem.readOnly), true) === readOnly,
      ),
  );
const isMountless = (launch: Launch) =>
  Option.exists(launch.maybeAssignment, ({ mount, filesystems }) => mount === digitalOceanMount && filesystems.length === 0);

async function requirePool(ctx: Reader) {
  const bindings = await ctx.db
    .query("resourceBindings")
    .withIndex("by_workflow_resource", (q) => q.eq("workflow", workflow))
    .take(2);
  if (
    bindings.length !== 1 ||
    !bindings.every(
      (worker) =>
        worker.resource === "machines" &&
        worker.provider === "compute" &&
        worker.type === "worker" &&
        isPoolConnection(worker.connection) &&
        worker.instance === pool,
    )
  ) {
    throw new Error("The proof needs only its declared worker pool before binding inputs");
  }
}

async function requireDrained(ctx: Reader) {
  for (const state of ["starting", "running"] as const) {
    const maybeActive = Option.fromNullOr(
      await ctx.db
        .query("computeLaunches")
        .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
        .first(),
    );
    if (Option.isSome(maybeActive)) throw new Error("The proof still has an active worker");
  }
}

/** Serialize proof jobs before the first helper starts. A lost reply can be retried with the same fixture. */
export const begin = internalMutation({
  args: {
    ...owner,
    account: v.string(),
    job: v.string(),
    region: v.string(),
    placementWorker: v.optional(v.string()),
    reservedShareId: v.optional(v.string()),
    ownership: v.union(v.literal("reserved"), v.literal("planned")),
    binding: v.object({ workflow: v.literal(workflow), resource: v.literal("inputs"), connection: v.string(), instance: v.string() }),
  },
  handler: async (ctx, { binding, ...identity }) => {
    const args = { ...identity, filesystem: binding.instance, providerName: "jive-" + binding.instance.replace("/", "-") };
    const maybePlacementWorker = Option.fromUndefinedOr(args.placementWorker);
    const maybeReservedShareId = Option.fromUndefinedOr(args.reservedShareId);
    if (
      !/^[a-z]+[0-9]+$/.test(args.region) ||
      !isPoolConnection(binding.connection) ||
      !/^proof-[a-f0-9]{32}$/.test(args.fixture) ||
      !/^[0-9]+-[0-9]+$/.test(args.job) ||
      !args.filesystem.startsWith(pool + "/") ||
      !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(args.filesystem.slice(pool.length + 1))
    ) {
      throw new Error("Invalid proof identity");
    }
    if (args.ownership === "planned") {
      if (
        args.filesystem !== temporaryFilesystem ||
        !Option.exists(maybePlacementWorker, (worker) => proofWorker.test(worker)) ||
        Option.isSome(maybeReservedShareId)
      ) {
        throw new Error("Invalid temporary share");
      }
    } else if (Option.isSome(maybePlacementWorker) || !Option.exists(maybeReservedShareId, safeProviderId)) {
      throw new Error("Missing exact reserved share");
    }
    const maybeUnfinished = Option.filter(await maybeLatestProof(ctx), ({ maybeCleanedAt }) => Option.isNone(maybeCleanedAt));
    if (Option.isSome(maybeUnfinished)) {
      const previous = maybeUnfinished.value;
      if (
        previous.fixture === args.fixture &&
        previous.job === args.job &&
        previous.filesystem === args.filesystem &&
        previous.ownership === args.ownership &&
        previous.region === args.region &&
        Equal.equals(previous.maybePlacementWorker, maybePlacementWorker) &&
        Equal.equals(previous.maybeReservedShareId, maybeReservedShareId) &&
        previous.account === args.account &&
        Option.isNone(previous.maybeDisabledAt) &&
        Option.isNone(previous.maybeTask)
      )
        return previous.id;
      throw new Error("Reconcile the previous proof before starting another");
    }
    const queue = await ctx.runQuery(counts, { workflow });
    if ([...queue.lines, ...queue.steps].some(({ tasks }) => tasks > 0)) throw new Error("Reconcile the previous proof queue first");
    await requirePool(ctx);
    return ctx.db.insert("computeProofs", { ...args, connection: binding.connection });
  },
});

/** One approval covers one create request, including lost replies and later job attempts. */
export const arm = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const maybeProof = Option.filter(
      await maybeLatestProof(ctx),
      (proof) => proof.fixture === fixture && Option.isNone(proof.maybeDisabledAt) && proof.ownership !== "reserved",
    );
    const maybePlacementWorker = Option.flatMap(maybeProof, (proof) => proof.maybePlacementWorker);
    if (Option.isNone(maybeProof) || Option.isNone(maybePlacementWorker)) throw new Error("No temporary proof");
    const proof = maybeProof.value;
    const maybeSpent = Option.fromNullOr(
      await ctx.db
        .query("computeProofs")
        .withIndex("by_allocation", (q) => q.eq("allocationAttempted", true))
        .first(),
    );
    if (Option.isSome(maybeSpent)) throw new Error("The one temporary share allocation was already attempted");
    await requirePool(ctx);
    const maybeLaunch = await maybeLaunchOf(ctx, maybePlacementWorker.value);
    if (
      !isPoolConnection(proof.connection) ||
      !Option.exists(
        maybeLaunch,
        (launch) =>
          Option.contains(launch.maybeWorkflow, "computeCheck") &&
          Option.contains(launch.maybeResource, "machines") &&
          launch.holder === "workflow:computeCheck" &&
          launch.state === "ended" &&
          Option.contains(launch.maybeResult, "succeeded") &&
          isPoolConnection(digitalOceanMount + ":" + launch.connection) &&
          (isMountless(launch) || (Option.isNone(launch.maybeAssignment) && Option.isNone(launch.maybeReceipt))),
      )
    ) {
      throw new Error("Missing mountless worker placement");
    }
    const armedAt = Date.now();
    await ctx.db.patch(proof.id, { allocationAttempted: true, armedAt, ownership: "ambiguous" });
    return armedAt;
  },
});

/** Only the exact create response establishes ownership. A later get alone cannot do that. */
export const allocated = internalMutation({
  args: { ...owner, creation: filesystemCreation },
  handler: async (ctx, { fixture, creation }) => {
    const maybeProof = Option.filter(
      await maybeLatestProof(ctx),
      (proof) =>
        proof.allocationAttempted &&
        Option.isSome(proof.maybeArmedAt) &&
        proof.fixture === fixture &&
        Option.isNone(proof.maybeCleanedAt) &&
        (proof.ownership === "ambiguous" || proof.ownership === "owned") &&
        safeProviderId(creation.shareId) &&
        creation.region === proof.region &&
        (Option.isNone(proof.maybeCreation) || Option.contains(maybeShareIdOf(proof), creation.shareId)),
    );
    if (Option.isNone(maybeProof)) throw new Error("Share identity changed");
    const { id, maybeCreation } = maybeProof.value;
    if (Option.isNone(maybeCreation)) await ctx.db.patch(id, { ownership: "owned", creation, createdAt: Date.now() });
    return creation.shareId;
  },
});

async function maybePriorPlacement(ctx: Reader) {
  const maybeLast = Option.fromNullOr(
    await ctx.db
      .query("computeLaunches")
      .withIndex("by_workflow_state", (q) => q.eq("workflow", "computeCheck").eq("state", "ended"))
      .order("desc")
      .first(),
  );
  const maybeLaunch = Option.filter(
    Option.map(maybeLast, launchOf),
    (launch) =>
      isPoolConnection(digitalOceanMount + ":" + launch.connection) &&
      launch.holder === "workflow:computeCheck" &&
      Option.contains(launch.maybeResource, "machines") &&
      Option.contains(launch.maybeResult, "succeeded") &&
      !launch.cleanupUnconfirmed &&
      proofWorker.test(launch.worker),
  );
  return Option.flatMap(maybeLaunch, (launch) => {
    const legacy = Option.isNone(launch.maybeAssignment) && Option.isNone(launch.maybeReceipt);
    return legacy || (isMountless(launch) && isOurReceipt(launch)) ? Option.some({ worker: launch.worker, legacy }) : Option.none();
  });
}

export const priorPlacement = internalQuery({
  args: {},
  handler: (ctx) => maybePriorPlacement(ctx).then(Option.getOrNull),
});

// The launcher's fingerprint of an assignment covers the whole binding, so the answer is checked and passed on as it is: decoding would drop what this schema doesn't name.
const isBoundResource = Schema.is(
  Schema.Struct({
    status: Schema.Literal("bound"),
    bound: Schema.Struct({
      connection: Schema.String,
      instance: Schema.String,
      provider: Schema.String,
      type: Schema.String,
      immutableId: Schema.optionalKey(Schema.String),
    }),
  }),
);
type TakeInput = Parameters<typeof computeTakeAllowed>[0];
// The application schema includes the launcher tables alongside its own tables.
const readsLauncherTables = (db: unknown): db is TakeInput["db"] => Predicate.isNotNullish(db);

async function exactRun({ ctx, proof, run, step }: { ctx: GenericQueryCtx<Model>; proof: Proof; run: string; step: ProofStep }) {
  if (Option.isNone(proof.maybeTask) || Option.isSome(proof.maybeDisabledAt) || !isPoolConnection(proof.connection) || Option.isNone(proof.maybeShare)) {
    throw new Error("Proof is not active");
  }
  const task = proof.maybeTask.value;
  const share = proof.maybeShare.value;
  const [maybeLease, maybeActive, maybeTask, maybeMachines, maybeInputs, maybeRegistered, maybePreparation] = await Promise.all([
    maybeLeaseOf(ctx, run),
    maybeRunOf(ctx, run),
    maybeTaskOf(ctx, task),
    maybeBindingOf(ctx, "machines"),
    ctx.runQuery(resourceOfRun, { workflow, step, run, resource: "inputs" }).then(Option.liftPredicate(isBoundResource)),
    ctx.runQuery(platform.workflows.get, { workflow }).then(Option.fromNullOr),
    ctx.db.query("computePreparation").withIndex("by_creation_time").unique().then(Option.fromNullOr),
  ]);
  const maybeWorker = Option.flatMap(maybeLease, ({ device }) => maybeProofWorkerOf(device));
  if (Option.isNone(maybeLease) || Option.isNone(maybeWorker) || Option.isNone(maybeMachines) || Option.isNone(maybeInputs)) {
    throw new Error("The run does not own the pinned proof bindings");
  }
  const lease = maybeLease.value;
  const machines = maybeMachines.value;
  const inputs = maybeInputs.value.bound;
  if (
    lease.workflow !== workflow ||
    lease.task !== task ||
    lease.step !== step ||
    !Option.exists(maybeTask, (stored) => hasField(stored, "fixture", proof.fixture) && hasField(stored, "requestedBy", proof.job)) ||
    !Option.exists(maybeActive, (active) => active.workflow === workflow && active.step === step && active.task === task && active.status === "running") ||
    machines.connection !== proof.connection ||
    machines.instance !== pool ||
    machines.provider !== "compute" ||
    machines.type !== "worker" ||
    inputs.connection !== proof.connection ||
    inputs.instance !== proof.filesystem ||
    inputs.provider !== "compute" ||
    inputs.type !== "filesystem" ||
    !Option.contains(Option.fromUndefinedOr(inputs.immutableId), share.shareId)
  ) {
    throw new Error("The run does not own the pinned proof bindings");
  }
  const maybeLaunch = Option.filter(
    await maybeLaunchOf(ctx, maybeWorker.value),
    (launch) =>
      Option.contains(launch.maybeWorkflow, workflow) &&
      launch.holder === holder &&
      Option.contains(launch.maybeResource, "machines") &&
      Option.contains(launch.maybeStep, step) &&
      launch.state !== "ended" &&
      !launch.cleanupUnconfirmed &&
      Date.now() < launch.deadline &&
      isOurReceipt(launch) &&
      mountsOnlyProof(launch, proof, steps[step].readOnly),
  );
  const maybeAssignmentIdentity = Option.flatMap(
    Option.flatMap(maybeLaunch, ({ maybeAssignment }) => maybeAssignment),
    ({ maybeIdentity }) => maybeIdentity,
  );
  if (Option.isNone(maybeLaunch) || Option.isNone(maybeAssignmentIdentity)) throw new Error("The live worker does not match the pinned proof assignment");
  const isPrepared = Option.exists(
    maybePreparation,
    (preparation) =>
      preparation.active && preparation.organization === installation.name && Option.contains(Option.fromUndefinedOr(preparation.workerScopedPool), pool),
  );
  if (
    Option.isNone(maybeProofDefinition) ||
    Option.isNone(maybeRegistered) ||
    !isPrepared ||
    !readsLauncherTables(ctx.db) ||
    !(await computeTakeAllowed({
      db: ctx.db,
      device: lease.device,
      maybeWorkerScopedPool: Option.some(pool),
      definition: maybeProofDefinition.value,
      maybeRegistered,
      steps: [{ workflow, step }],
      requirements: [
        {
          name: "machines",
          status: "bound",
          binding: {
            connection: machines.connection,
            instance: machines.instance,
            provider: machines.provider,
            type: machines.type,
          },
        },
        { name: "inputs", status: "bound", binding: inputs },
      ],
    }))
  ) {
    throw new Error("The live worker's launch assignment no longer matches the proof");
  }
  const { worker, connection } = maybeLaunch.value;
  return { worker, connection, id: pool, assignmentIdentity: maybeAssignmentIdentity.value, caller: { organization: installation.name, holder } };
}

export const placementTarget = internalQuery({
  args: placementRequest,
  handler: async (ctx, { run, step }) => {
    const maybeProof = await maybeLatestProof(ctx);
    if (Option.isNone(maybeProof)) throw new Error("Missing proof");
    return exactRun({ ctx, proof: maybeProof.value, run, step });
  },
});

const isEmptyRecord = (value: unknown) => Option.exists(decodeFields(value), Record.isEmptyRecord);

/** Called through the existing worker resource RPC after it authenticates the run's device. */
export const callResource = internalActionGeneric({
  args: { workflow: v.string(), step: v.string(), run: v.string(), resource: v.string(), module: v.string(), function: v.string(), args: v.optional(v.any()) },
  handler: async (ctx, request): Promise<unknown> => {
    if (request.module !== "workers" || request.function !== "getPlacement") {
      return ctx.runAction(regularResourceCall, request);
    }
    const { step, run, resource } = request;
    if (
      request.workflow !== workflow ||
      !isProofStep(step) ||
      resource !== "machines" ||
      Option.exists(Option.fromUndefinedOr<unknown>(request.args), (args) => !isEmptyRecord(args))
    ) {
      return { status: "refused", reason: "Placement requires this device's proof run and its declared machines binding" };
    }
    const { assignmentIdentity, ...target } = await ctx.runQuery(placementTargetRef, { run, step });
    const machine = await ctx.runAction(digitalOcean.workers.getPlacement, target);
    if (machine.status !== "found") throw new Error("The proof Droplet could not be verified while live");
    await ctx.runMutation(persistPlacement, { run, step, worker: target.worker, connection: target.connection, assignmentIdentity, machine });
    return { status: "verified" };
  },
});

export const placed = internalMutation({
  args: { ...placementRequest, worker: v.string(), connection: v.string(), assignmentIdentity: v.string(), machine: foundMachine },
  handler: async (ctx, { run, step, worker, connection, assignmentIdentity, machine }) => {
    const maybeProof = await maybeLatestProof(ctx);
    const maybeShare = Option.flatMap(maybeProof, (proof) => Option.filter(proof.maybeShare, (share) => Option.contains(maybeShareIdOf(proof), share.shareId)));
    if (
      Option.isNone(maybeProof) ||
      Option.isNone(maybeShare) ||
      machine.region !== maybeShare.value.region ||
      !safeProviderId(machine.vpcId) ||
      !maybeShare.value.vpcIds.includes(machine.vpcId) ||
      !Number.isSafeInteger(machine.dropletId) ||
      machine.dropletId <= 0
    ) {
      throw new Error("The worker placement does not match the exact share");
    }
    const proof = maybeProof.value;
    const current = await exactRun({ ctx, proof, run, step });
    if (current.worker !== worker || current.connection !== connection || current.assignmentIdentity !== assignmentIdentity) {
      throw new Error("Proof placement target changed");
    }
    const maybePrevious = proof.maybePlacements[step];
    if (Option.isSome(maybePrevious)) {
      const previous = maybePrevious.value;
      if (
        previous.run !== run ||
        previous.worker !== worker ||
        previous.dropletId !== machine.dropletId ||
        previous.vpcId !== machine.vpcId ||
        !Option.contains(Option.fromUndefinedOr(previous.assignmentIdentity), assignmentIdentity)
      ) {
        throw new Error("Proof placement changed");
      }
      return previous.verifiedAt;
    }
    const verifiedAt = Date.now();
    await ctx.db.patch(proof.id, {
      [steps[step].receipt]: {
        run,
        worker,
        assignmentIdentity,
        shareId: maybeShare.value.shareId,
        region: machine.region,
        vpcId: machine.vpcId,
        dropletId: machine.dropletId,
        verifiedAt,
      },
    });
    return verifiedAt;
  },
});

type StepRun = Option.Option.Value<Awaited<ReturnType<typeof maybeTaskOf>>>["stepRuns"][number];
const endedAs = (run: StepRun, end: string) => run.status === "ended" && Option.contains(Option.fromUndefinedOr(run.endState), end);
const ranOn = (run: StepRun, { worker }: { readonly worker: string }) => Option.contains(Option.fromUndefinedOr(run.worker), DEVICE + worker);

/** Throws unless the run may end the proof's step this way. */
async function requireProofEnd(ctx: GenericMutationCtx<Model>, { run, endState }: { readonly run: string; readonly endState: string }) {
  const maybeLease = await maybeLeaseOf(ctx, run);
  if (Option.isNone(maybeLease) || !isProofStep(maybeLease.value.step)) throw new Error("Unknown proof run");
  const { device, task } = maybeLease.value;
  const step = maybeLease.value.step;
  const maybeProof = Option.filter(await maybeLatestProof(ctx), ({ maybeTask }) => Option.contains(maybeTask, task));
  if (Option.isNone(maybeProof)) {
    // A pre-binding worker can finish its already leased run. It can never satisfy a proof receipt.
    const maybeWorker = maybeProofWorkerOf(device);
    const maybeLaunch = Option.isSome(maybeWorker) ? await maybeLaunchOf(ctx, maybeWorker.value) : Option.none();
    if (
      step !== "onMountedMachine" ||
      !Option.exists(
        maybeLaunch,
        (legacy) =>
          Option.contains(legacy.maybeWorkflow, workflow) &&
          legacy.state === "running" &&
          Option.isNone(legacy.maybeAssignment) &&
          Option.isNone(legacy.maybeReceipt),
      )
    ) {
      throw new Error("This run does not belong to the proof");
    }
    return;
  }
  const { maybePlacements, maybeDisabledAt } = maybeProof.value;
  const failed = endState === "failed";
  if (
    Option.isSome(maybeDisabledAt) ||
    (!failed &&
      (!steps[step].ends.some((end) => end === endState) ||
        !Option.exists(maybePlacements[step], (receipt) => receipt.run === run && DEVICE + receipt.worker === device)))
  ) {
    throw new Error("This proof run has no matching placement receipt");
  }
  if (step !== "cleanupInputs" || failed) return;
  const maybeTask = await maybeTaskOf(ctx, task);
  const checked = Option.exists(Option.all([maybeTask, maybePlacements.onMountedMachine]), ([{ stepRuns }, placement]) =>
    stepRuns.some((each) => each.step === "onMountedMachine" && endedAs(each, "checked") && ranOn(each, placement)),
  );
  if (Option.isNone(maybeTask) || (endState === "cleaned") !== checked) throw new Error("Cleanup cannot change the proof verdict");
}

/** The existing device-authenticated completion path accepts success only for the run that rendezvoused. */
export const complete = internalMutation({
  args: {
    workflow: v.string(),
    run: v.string(),
    endState: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.array(v.object({ name: v.string(), ref: v.string() }))),
    measurements: v.optional(v.any()),
    note: v.optional(v.string()),
    listed: v.optional(v.array(v.any())),
    others: v.optional(v.array(v.any())),
  },
  handler: async (ctx, args) => {
    if (args.workflow === workflow) await requireProofEnd(ctx, args);
    await ctx.runMutation(regularComplete, args);
  },
});

export const activeWorkers = internalQuery({
  args: { proofOnly: v.boolean() },
  handler: async (ctx, { proofOnly }) => {
    const rows = await Promise.all(
      (["starting", "running"] as const).map((state) =>
        proofOnly
          ? ctx.db
              .query("computeLaunches")
              .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
              .take(256)
          : ctx.db
              .query("computeLaunches")
              .withIndex("by_state", (q) => q.eq("state", state))
              .take(256),
      ),
    );
    return rows
      .flat()
      .filter((row) => row.worker.startsWith(pool + "/") && (!proofOnly || Option.contains(Option.fromNullOr(row.workflow), workflow)))
      .map(Struct.pick(["worker", "workflow", "state", "deadline"]));
  },
});

const networksOf = ({ vpcIds }: { readonly vpcIds: ReadonlyArray<string> }) => [...new Set(vpcIds)].sort().join(",");

/** Bind the proof input and request work atomically. A late request cannot overtake disable. */
export const submit = internalMutation({
  args: { ...owner, share: readyProofShare },
  handler: async (ctx, { fixture, share }) => {
    const maybeProof = Option.filter(
      await maybeLatestProof(ctx),
      (proof) =>
        (proof.ownership === "reserved" || proof.ownership === "owned") &&
        proof.fixture === fixture &&
        Option.isNone(proof.maybeDisabledAt) &&
        isPoolConnection(proof.connection),
    );
    if (Option.isNone(maybeProof)) throw new Error("Proof is not active");
    const proof = maybeProof.value;
    if (!Option.contains(maybeShareIdOf(proof), share.shareId) || share.region !== proof.region || !share.vpcIds.length || !share.vpcIds.every(safeProviderId))
      throw new Error("The ready share does not match the proof");
    if (Option.isSome(proof.maybeTask)) {
      if (!Option.exists(proof.maybeShare, (kept) => kept.shareId === share.shareId && networksOf(kept) === networksOf(share))) {
        throw new Error("The ready share changed");
      }
      return proof.maybeTask.value;
    }
    await requirePool(ctx);
    await ctx.runMutation(bind, { workflow, resource: "inputs", connection: proof.connection, instance: proof.filesystem, immutableId: share.shareId });
    if (!Option.exists(await maybeBindingOf(ctx, "inputs"), (pinned) => Option.contains(Option.fromUndefinedOr(pinned.immutableId), share.shareId))) {
      throw new Error("The organization did not persist the exact filesystem binding");
    }
    const task = await ctx.runMutation(create, { workflow, event: "request", fields: { fixture, requestedBy: proof.job } });
    await ctx.db.patch(proof.id, { task, share });
    return task;
  },
});

/** What the platform and the launcher say of the step that a placement belongs to. */
async function evidenceOf(ctx: GenericMutationCtx<Model>, { maybePlacements }: Proof, step: ProofStep) {
  const maybePlacement = maybePlacements[step];
  if (Option.isNone(maybePlacement)) return Option.none();
  const placement = maybePlacement.value;
  const [maybeRun, maybeLaunch] = await Promise.all([maybeRunOf(ctx, placement.run), maybeLaunchOf(ctx, placement.worker)]);
  return Option.map(Option.all({ run: maybeRun, launch: maybeLaunch }), (found) => ({ placement, ...found }));
}
type Evidence = Option.Option.Value<Awaited<ReturnType<typeof evidenceOf>>>;

/** Whether the step ran for this proof's task, on the proof's share, on exactly the machine that was placed. */
const isProofs = ({ placement, run, launch }: Evidence, proof: Proof, step: ProofStep) => {
  const maybeIdentity = Option.fromUndefinedOr(placement.assignmentIdentity);
  return (
    run.status === "ended" &&
    run.step === step &&
    Option.contains(proof.maybeTask, run.task) &&
    Option.contains(maybeShareIdOf(proof), placement.shareId) &&
    Option.isSome(maybeIdentity) &&
    Option.exists(launch.maybeAssignment, (assignment) => Equal.equals(assignment.maybeIdentity, maybeIdentity))
  );
};

/** How the cleanup has to end, by how its task did. */
const CLEANUP_ENDS: Readonly<Record<string, string>> = { checked: "cleaned", failed: "cleanedAfterFailure" };

/** What the proof's job is told. Its script reads a worker that is null as none. */
const Verdict = Schema.Struct({
  disabled: Schema.Boolean,
  verified: Schema.Boolean,
  fixtureCleaned: Schema.Boolean,
  placedWorker: Schema.OptionFromNullOr(Schema.String),
});

/** Save the task receipt and withdraw only the test input in one transaction. */
export const disable = internalMutation({
  args: owner,
  handler: async (ctx, { fixture }) => {
    const maybeProof = Option.filter(await maybeLatestProof(ctx), (proof) => proof.fixture === fixture);
    if (Option.isNone(maybeProof)) throw new Error("Proof owner changed");
    const proof = maybeProof.value;
    if (Option.isNone(proof.maybeDisabledAt)) {
      const maybeTask = Option.isSome(proof.maybeTask) ? await maybeTaskOf(ctx, proof.maybeTask.value) : Option.none();
      const [maybeMounted, maybeCleanup] = await Promise.all([evidenceOf(ctx, proof, "onMountedMachine"), evidenceOf(ctx, proof, "cleanupInputs")]);
      const maybeReport = Option.flatMap(maybeTask, ({ files }) => Array.findFirst(files, (file) => file.name === "machine.json"));
      const maybeWorker = Option.flatMap(maybeTask, ({ stepRuns }) =>
        Array.findFirst(stepRuns, (run) =>
          run.step === "onMountedMachine" && endedAs(run, "checked")
            ? Option.filter(
                Option.fromUndefinedOr(run.worker),
                (worker) => worker.startsWith(DEVICE + pool + "/") && Option.exists(Option.fromUndefinedOr(run.note), (note) => note.includes("(EROFS)")),
              )
            : Option.none(),
        ),
      );
      const maybeFixtureCleanedAt = Option.gen(function* () {
        const task = yield* maybeTask;
        const cleanup = yield* Option.filter(maybeCleanup, (evidence) => isProofs(evidence, proof, "cleanupInputs"));
        const end = yield* Option.flatMap(Option.fromUndefinedOr(task.endedAs), (ended) => Record.get(CLEANUP_ENDS, ended));
        const run = yield* Array.findFirst(task.stepRuns, (each) => each.step === "cleanupInputs" && endedAs(each, end) && ranOn(each, cleanup.placement));
        return yield* Option.filter(Option.fromUndefinedOr(run.endedAt), () => hasField(task, "fixture", fixture) && hasField(task, "requestedBy", proof.job));
      });
      const verified =
        Option.isSome(maybeFixtureCleanedAt) &&
        Option.isSome(maybeReport) &&
        Option.exists(Option.all([maybeTask, maybeMounted, maybeWorker]), ([task, evidence, worker]) => {
          const { launch } = evidence;
          return (
            DEVICE + evidence.placement.worker === worker &&
            isProofs(evidence, proof, "onMountedMachine") &&
            Option.contains(Option.fromUndefinedOr(task.endedAs), "checked") &&
            hasField(task, "machine", evidence.placement.worker) &&
            Option.contains(launch.maybeWorkflow, workflow) &&
            launch.holder === holder &&
            Option.contains(launch.maybeStep, "onMountedMachine") &&
            Option.contains(launch.maybeResource, "machines") &&
            isOurReceipt(launch) &&
            mountsOnlyProof(launch, proof, true) &&
            launch.state === "ended" &&
            Option.exists(launch.maybeResult, (result) => result === "succeeded" || result === "removed")
          );
        });
      const maybeBinding = await maybeBindingOf(ctx, "inputs");
      if (Option.isSome(maybeBinding)) {
        const binding = maybeBinding.value;
        const maybeShareId = maybeShareIdOf(proof);
        if (
          Option.isNone(proof.maybeTask) ||
          binding.connection !== proof.connection ||
          binding.instance !== proof.filesystem ||
          Option.isNone(maybeShareId) ||
          !Option.contains(Option.fromUndefinedOr(binding.immutableId), maybeShareId.value) ||
          binding.provider !== "compute" ||
          binding.type !== "filesystem"
        )
          throw new Error("Proof binding changed");
        await ctx.runMutation(unbind, { workflow, resource: "inputs" });
      }
      await ctx.db.patch(proof.id, {
        disabledAt: Date.now(),
        verified,
        ...Record.getSomes({ fixtureCleanedAt: maybeFixtureCleanedAt }),
        ...Record.getSomes({ report: Option.map(maybeReport, ({ ref }) => ref), worker: maybeWorker }),
      });
    }
    const maybeSaved = Option.map(Option.fromNullOr(await ctx.db.get(proof.id)), proofOf);
    return Schema.encodeSync(Verdict)({
      disabled: Option.exists(maybeSaved, ({ maybeDisabledAt }) => Option.isSome(maybeDisabledAt)),
      verified: Option.exists(maybeSaved, (saved) => saved.verified),
      fixtureCleaned: Option.exists(maybeSaved, ({ maybeFixtureCleanedAt }) => Option.isSome(maybeFixtureCleanedAt)),
      placedWorker: Option.flatMap(maybeSaved, ({ maybePlacements }) => Option.map(maybePlacements.onMountedMachine, ({ worker }) => worker)),
    });
  },
});

export const removing = internalMutation({
  args: { ...owner, shareId: v.string() },
  handler: async (ctx, { fixture, shareId }) => {
    const maybeProof = Option.filter(
      await maybeLatestProof(ctx),
      (proof) =>
        proof.fixture === fixture &&
        Option.isSome(proof.maybeDisabledAt) &&
        Option.isNone(proof.maybeCleanedAt) &&
        proof.ownership === "owned" &&
        Option.contains(maybeShareIdOf(proof), shareId),
    );
    if (Option.isNone(maybeProof)) throw new Error("Missing exact removal identity");
    await requireDrained(ctx);
    const { id, maybeRemovalRequestedAt } = maybeProof.value;
    if (Option.isSome(maybeRemovalRequestedAt)) return maybeRemovalRequestedAt.value;
    const removalRequestedAt = Date.now();
    await ctx.db.patch(id, { removalRequestedAt });
    return removalRequestedAt;
  },
});

export const finish = internalMutation({
  args: {
    ...owner,
    removed: v.optional(v.object({ shareId: v.string(), status: v.literal("missing") })),
    preserved: v.optional(v.string()),
    drained: v.optional(v.object({ worker: v.string(), machineRemovedAt: v.number() })),
  },
  handler: async (ctx, { fixture, ...receipts }) => {
    const maybeRemoved = Option.fromUndefinedOr(receipts.removed);
    const maybePreserved = Option.fromUndefinedOr(receipts.preserved);
    const maybeDrained = Option.fromUndefinedOr(receipts.drained);
    const maybeProof = Option.filter(await maybeLatestProof(ctx), (proof) => proof.fixture === fixture && Option.isSome(proof.maybeDisabledAt));
    if (Option.isNone(maybeProof)) throw new Error("Disable this proof first");
    const proof = maybeProof.value;
    const isRemovalExact = proof.allocationAttempted
      ? proof.ownership === "owned" &&
        Option.isSome(proof.maybeRemovalRequestedAt) &&
        Option.exists(maybeRemoved, ({ shareId }) => Option.contains(maybeShareIdOf(proof), shareId))
      : Option.isNone(maybeRemoved);
    if (!isRemovalExact) throw new Error("Missing exact removal receipt");
    const isReserved = proof.ownership === "reserved";
    if (
      (isReserved && Option.isSome(proof.maybeTask) && (Option.isNone(maybePreserved) || Option.isNone(proof.maybeFixtureCleanedAt))) ||
      Option.exists(maybePreserved, (shareId) => !isReserved || !Option.contains(proof.maybeReservedShareId, shareId))
    ) {
      throw new Error("Missing exact reservation cleanup receipt");
    }
    const isDrainExact = Option.match(proof.maybePlacements.onMountedMachine, {
      onNone: () => Option.isNone(maybeDrained),
      onSome: ({ worker }) =>
        Option.exists(maybeDrained, (drained) => drained.worker === worker && Number.isSafeInteger(drained.machineRemovedAt) && drained.machineRemovedAt > 0),
    });
    if (!isDrainExact) throw new Error("Missing exact worker cleanup receipt");
    if (Option.isSome(proof.maybeCleanedAt)) return;
    await requireDrained(ctx);
    const cleanedAt = Date.now();
    await ctx.db.patch(proof.id, {
      cleanedAt,
      ...Record.getSomes({
        deletedAt: Option.as(maybeRemoved, cleanedAt),
        workerRemovedAt: Option.map(maybeDrained, ({ machineRemovedAt }) => machineRemovedAt),
      }),
    });
  },
});
