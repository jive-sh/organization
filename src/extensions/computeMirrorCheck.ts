import {
  componentsGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type FunctionReference,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v, type GenericId, type Infer } from "convex/values";
import { Array as Arr, Option, Predicate, Schema } from "effect";
import manifest from "../../package.json";
import { computeScope } from "./computeScope";
import { platformOf } from "./platform";
import { maybePoolConnectionOf } from "./proofPool";
import { internalReference } from "./references";
import type schema from "./schema";

/**
 * The lease of the git mirror proof (jive-sh/workflow-platform#60). `computeMirrorCheck` keeps git mirrors on a share
 * its machines mount, reads `source`, and starts no machine while its CPU budget is 0. Nothing in this repository names
 * the GitHub connection `source` is read through: the deploy job passes it to `begin`.
 *
 * `begin` binds `source`, records the lease and schedules its `expire` 45 minutes later, in one transaction, then creates
 * the one share the repository's grant allows (resourceGrants.ts). Once DigitalOcean says the share is ready, the lease
 * binds it to `mirrors`, pinned to its ID, and raises the budget to 2. `end`, which the deploy job calls, and `expire`,
 * which runs whatever became of the job, both lower the budget, unbind both resources and start the share's removal,
 * once, for their own lease. The removal waits until no machine of the mirror check is live, removes the share, and
 * checks that DigitalOcean no longer has it; it stops only then.
 *
 * Convex runs a scheduled action at most once, so no action here schedules what comes after it: a mutation schedules the
 * next try before the action that makes this one, and an action that throws or never answers is followed by that try. A
 * creation that hasn't answered after 32 minutes, longer than a Convex action may run, is taken as lost: no creation is
 * still under way when its share is removed by its exact name, which the grant names and no other share has. An ID that
 * comes after all is kept, and the share is removed by it. Every function here is internal: only the deployment's key,
 * which the deploy job holds, reaches them.
 */

type Model = DataModelFromSchemaDefinition<typeof schema>;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric;
const internalAction: ActionBuilder<Model, "internal"> = internalActionGeneric;
type Reader = Pick<GenericQueryCtx<Model>, "db">;
type Writer = Pick<GenericMutationCtx<Model>, "db" | "runMutation" | "runQuery" | "scheduler">;
type Lease = Model["computeMirrorLeases"]["document"];

const workflow = "computeMirrorCheck";
const pool = computeScope.workerScopedPool;
const platform = platformOf(workflow);
/** The one share this proof creates, and the only one the repository's grant lets it create (resourceGrants.ts). */
export const MIRROR_SHARE = `${pool}/compute-mirror-temporary`;
/** The repository the proof's tasks start from: public, so its machines need no credential to fetch it. */
export const SOURCE_REPOSITORY = "jive-sh/workflow-platform";
/** DigitalOcean's smallest Standard share, 50 GiB, at $0.15 per GiB per month: at most $7.50. */
const SHARE_GIB = 50;
/** This repository's holder, which the grant names. */
const HOLDER = "repository:1477074706";
const MOUNT = "computeDigitalOcean";
const GITHUB_MOUNT = "github";
/** Long enough for the share to be made, three tasks to run on up to four machines, and the machines to be removed. */
const LEASE_MS = 45 * 60_000;
/**
 * How long a creation may take to answer before the lease takes it as lost and removes the share by its name: longer than
 * the 30 minutes a Convex action may run (docs.convex.dev/production/state/limits), so the action that creates it has
 * ended by then, whatever became of it.
 */
const ALLOCATE_WAIT_MS = 32 * 60_000;
/** How often, and how many times, the lease asks whether a new share is ready: 15 minutes in all. */
const READY_RETRY_MS = 20_000;
const READY_CHECKS = 45;
/** The removal tries each minute for its first 30 tries, then each hour, until the share is gone. */
const REMOVAL_RETRY_MS = 60_000;
const FAST_REMOVALS = 30;
const SLOW_REMOVAL_MS = 60 * 60_000;
const OFF = { agents: 0, cpu: 0 };
/** Two machines at a time, so two of them write one mirror at once. */
const ON = { agents: 0, cpu: 2 };

const expireReference = internalReference<"mutation">("computeMirrorCheck:expire");
const allocateReference = internalReference<"action">("computeMirrorCheck:allocate");
const allocatedReference = internalReference<"mutation">("computeMirrorCheck:allocated");
const allocationLostReference = internalReference<"mutation">("computeMirrorCheck:allocationLost");
const readinessTickReference = internalReference<"mutation">("computeMirrorCheck:readinessTick");
const awaitReadyReference = internalReference<"action">("computeMirrorCheck:awaitReady");
const readinessReference = internalReference<"mutation">("computeMirrorCheck:readiness");
const removalTickReference = internalReference<"mutation">("computeMirrorCheck:removalTick");
const removeShareReference = internalReference<"action">("computeMirrorCheck:removeShare");
const removalReference = internalReference<"mutation">("computeMirrorCheck:removal");
const leaseReference = internalReference<"query">("computeMirrorCheck:lease");
const machinesLiveReference = internalReference<"query">("computeMirrorCheck:machinesLive");
const bind = internalReference<"mutation">("workflows:bindResource");
const unbind = internalReference<"mutation">("workflows:unbindResource");

/** `mirrorFiles`, typed by what it answers, which `reports` hands to storage. */
type MirrorFiles = FunctionReference<"query", "internal", { task: string }, ReadonlyArray<{ ref: GenericId<"_storage">; device: string; writtenAt: number }>>;
const isMirrorFiles = (reference: unknown): reference is MirrorFiles => Predicate.isNotNullish(reference);
const mirrorFilesReference = Option.getOrThrow(
  Option.filter(Option.some<unknown>(internalReference<"query">("computeMirrorCheck:mirrorFiles")), isMirrorFiles),
);

const caller = { organization: "jive-sh", holder: HOLDER };
const shareIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const regionPattern = /^[a-z]+[0-9]+$/;
/** A Convex document ID, as a connector names a connection. */
const connectionPattern = /^[a-z0-9]{16,64}$/;
const refused = v.object({ status: v.literal("refused"), reason: v.string() });
type Missing = { readonly status: "missing" };

/** The functions of jive-connector-digitalocean's component this module calls, as its filesystem resource type defines them. */
interface DigitalOceanFilesystems {
  filesystems: {
    createFresh: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: typeof caller; id: string; region: string; sizeGib: number },
      { status: "created"; shareId: string; region: string } | Infer<typeof refused>
    >;
    getExact: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: typeof caller; id: string; shareId: string },
      { status: "found"; shareId: string; region: string; vpcIds: ReadonlyArray<string>; ready: boolean } | Missing | Infer<typeof refused>
    >;
    removeExact: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: typeof caller; id: string; shareId: string },
      { status: "removed" } | Missing | Infer<typeof refused>
    >;
    /** Finds the share by its exact name, in any region, and removes it by the ID DigitalOcean lists it under (`administer`). */
    remove: FunctionReference<
      "action",
      "internal",
      { connection: string; caller: typeof caller; id: string },
      { status: "removed" } | Missing | { status: "personNeeded"; reason: string; url: string } | Infer<typeof refused>
    >;
  };
}
// Convex types a component's functions only in the generated API. One that isn't there fails when it is called.
const isDigitalOcean = (component: unknown): component is DigitalOceanFilesystems => Predicate.isNotNullish(component);
const digitalOcean = () =>
  Option.getOrThrowWith(Option.filter(Option.fromNullishOr<unknown>(componentsGeneric()[MOUNT]), isDigitalOcean), () => new Error(`no ${MOUNT} component`));

/** The pool's connection the manifest binds the mirror check's machines to, whole and as the connector names it. */
const poolConnection = () =>
  Option.getOrThrowWith(
    maybePoolConnectionOf(manifest.jive.organization, { workflow, pool }),
    () => new Error(`the manifest binds ${workflow}'s machines to no single ${pool} pool`),
  );
const connectorConnection = () => poolConnection().slice(MOUNT.length + 1);

const shareState = v.union(v.literal("creating"), v.literal("created"), v.literal("ready"), v.literal("removing"), v.literal("removed"));
const endedAs = v.union(v.literal("checked"), v.literal("failed"), v.literal("expired"));
const leaseView = v.object({
  lease: v.id("computeMirrorLeases"),
  active: v.boolean(),
  region: v.string(),
  startedAt: v.number(),
  expiresAt: v.number(),
  share: shareState,
  shareId: v.optional(v.string()),
  readyAt: v.optional(v.number()),
  readyChecks: v.number(),
  removalAttempts: v.number(),
  nextRemovalAt: v.optional(v.number()),
  endedAt: v.optional(v.number()),
  endedAs: v.optional(endedAs),
  removedAt: v.optional(v.number()),
  reason: v.optional(v.string()),
});
const someOf = <A>(name: string, maybe: Option.Option<A>) => Option.match(maybe, { onNone: () => ({}), onSome: (one) => ({ [name]: one }) });
const viewOf = (row: Lease): Infer<typeof leaseView> => ({
  lease: row._id,
  active: row.active,
  region: row.region,
  startedAt: row.startedAt,
  expiresAt: row.expiresAt,
  share: row.share,
  readyChecks: row.readyChecks,
  removalAttempts: row.removalAttempts,
  ...someOf("shareId", Option.fromUndefinedOr(row.shareId)),
  ...someOf("readyAt", Option.fromUndefinedOr(row.readyAt)),
  ...someOf("nextRemovalAt", Option.fromUndefinedOr(row.nextRemovalAt)),
  ...someOf("endedAt", Option.fromUndefinedOr(row.endedAt)),
  ...someOf("endedAs", Option.fromUndefinedOr(row.endedAs)),
  ...someOf("removedAt", Option.fromUndefinedOr(row.removedAt)),
  ...someOf("reason", Option.fromUndefinedOr(row.reason)),
});
const LeaseRead = Schema.Struct({
  active: Schema.Boolean,
  region: Schema.String,
  share: Schema.String,
  shareId: Schema.optionalKey(Schema.String),
});
const readLease = Schema.decodeUnknownSync(LeaseRead);

const maybeActiveLease = async (ctx: Reader) =>
  Option.fromNullOr(
    await ctx.db
      .query("computeMirrorLeases")
      .withIndex("by_active", (q) => q.eq("active", true))
      .first(),
  );

/** The lease `lease`: its ID was made by `begin`, and a lease is never deleted. */
const leaseNamed = async (ctx: Reader, lease: Lease["_id"]) =>
  Option.getOrThrowWith(Option.fromNullOr(await ctx.db.get(lease)), () => new Error(`no lease ${lease} of the mirror check`));

/** Whether any machine of the pool is starting or running, whichever workflow it is for. */
const isPoolBusy = async (ctx: Reader) => {
  for (const state of ["starting", "running"] as const) {
    const live = await ctx.db
      .query("computeLaunches")
      .withIndex("by_state", (q) => q.eq("state", state))
      .take(256);
    if (live.some((row) => row.worker.startsWith(pool + "/"))) return true;
  }
  return false;
};

/** Whether a machine of the mirror check is starting or running: only those mount the share. */
const areMachinesLive = async (ctx: Reader) => {
  for (const state of ["starting", "running"] as const) {
    const maybeLive = Option.fromNullOr(
      await ctx.db
        .query("computeLaunches")
        .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
        .first(),
    );
    if (Option.isSome(maybeLive)) return true;
  }
  return false;
};

/** The newest lease whose share isn't confirmed removed: while there is one, no second share is created. */
const maybeOutstandingShare = async (ctx: Reader) => {
  const recent = await ctx.db.query("computeMirrorLeases").withIndex("by_creation_time").order("desc").take(32);
  return Arr.findFirst(recent, (row) => row.share !== "removed");
};

/** Starts removing the share of `row`, once: by its ID if its creation returned one, by its name if not. */
const startRemoval = async (ctx: Writer, row: Lease) => {
  if (row.share === "removing" || row.share === "removed") return;
  await ctx.db.patch(row._id, { share: "removing" });
  await ctx.scheduler.runAfter(0, removalTickReference, { lease: row._id });
};

/**
 * Ends the lease `lease` as `how` if it is still active: lowers the budget, unbinds `mirrors` and `source`, and starts
 * the removal of a share it has, in one transaction. A creation still unanswered is left to `allocated` or
 * `allocationLost`, which remove what it made. A lease that has ended already is left as it is, and so is the budget,
 * which an owner may have raised since. `expire` is the lease's own scheduled call, so it cancels nothing.
 */
const endLease = async (ctx: Writer, lease: Lease["_id"], how: Infer<typeof endedAs>) => {
  const row = await leaseNamed(ctx, lease);
  if (!row.active) return viewOf(row);
  await ctx.runMutation(platform.workflows.setBudgets, { workflow, budgets: OFF });
  await ctx.runMutation(unbind, { workflow, resource: "mirrors" });
  await ctx.runMutation(unbind, { workflow, resource: "source" });
  const maybeExpiry = Option.fromUndefinedOr(row.expiry);
  if (how !== "expired" && Option.isSome(maybeExpiry)) await ctx.scheduler.cancel(maybeExpiry.value);
  const ending = { active: false, endedAt: Date.now(), endedAs: how };
  await ctx.db.patch(row._id, ending);
  if (row.share === "created" || row.share === "ready") await startRemoval(ctx, { ...row, ...ending });
  return viewOf(await leaseNamed(ctx, lease));
};

/**
 * Binds `source` to `jive-sh/workflow-platform` through the GitHub connection `source`, records a lease and schedules its
 * `expire`, the share's creation and the moment that creation is taken as lost, in one transaction. Refused while another
 * lease is active, while a share an earlier lease created isn't confirmed removed, while any machine of the pool is live,
 * and while the mirror check's budget is anything but 0.
 */
export const begin = internalMutation({
  args: { requestedBy: v.string(), region: v.string(), source: v.string() },
  returns: v.union(v.object({ status: v.literal("begun"), lease: v.id("computeMirrorLeases"), expiresAt: v.number() }), refused),
  handler: async (ctx, { requestedBy, region, source }) => {
    const refusal = (reason: string) => ({ status: "refused" as const, reason });
    if (!regionPattern.test(region)) return refusal(`${region} isn't a DigitalOcean region`);
    if (!connectionPattern.test(source)) return refusal("source isn't a connection ID");
    if (Option.isSome(await maybeActiveLease(ctx))) return refusal("another lease of the mirror check is active");
    const maybeOutstanding = await maybeOutstandingShare(ctx);
    if (Option.isSome(maybeOutstanding)) {
      const earlier = maybeOutstanding.value;
      const why = Option.match(Option.fromUndefinedOr(earlier.reason), { onNone: () => "", onSome: (reason) => `: ${reason}` });
      return refusal(
        `the organization is still removing ${MIRROR_SHARE} of lease ${earlier._id} (${earlier.share}, try ${earlier.removalAttempts}${why}); the next lease begins once it is gone`,
      );
    }
    if (await isPoolBusy(ctx)) return refusal(`a machine of ${pool} is starting or running`);
    const maybeRegistered = Option.fromNullOr(await ctx.runQuery(platform.workflows.get, { workflow }));
    if (Option.isNone(maybeRegistered)) return refusal(`${workflow} isn't registered`);
    const { budgets } = maybeRegistered.value;
    if (budgets.cpu !== OFF.cpu || budgets.agents !== OFF.agents) return refusal(`${workflow}'s budgets aren't 0: an owner set them`);
    await ctx.runMutation(bind, {
      workflow,
      resource: "source",
      provider: "git-host",
      type: "repository",
      connection: `${GITHUB_MOUNT}:${source}`,
      instance: SOURCE_REPOSITORY,
    });
    const startedAt = Date.now();
    const expiresAt = startedAt + LEASE_MS;
    const lease = await ctx.db.insert("computeMirrorLeases", {
      active: true,
      requestedBy,
      region,
      startedAt,
      expiresAt,
      share: "creating",
      readyChecks: 0,
      removalAttempts: 0,
    });
    const expiry = await ctx.scheduler.runAt(expiresAt, expireReference, { lease });
    await ctx.db.patch(lease, { expiry });
    await ctx.scheduler.runAfter(ALLOCATE_WAIT_MS, allocationLostReference, { lease });
    await ctx.scheduler.runAfter(0, allocateReference, { lease });
    return { status: "begun" as const, lease, expiresAt };
  },
});

/** Creates the share for the lease `lease`, and records the answer at once. */
export const allocate = internalAction({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = readLease(await ctx.runQuery(leaseReference, { lease }));
    if (!row.active || row.share !== "creating") return;
    const answer = await ctx.runAction(digitalOcean().filesystems.createFresh, {
      connection: connectorConnection(),
      caller,
      id: MIRROR_SHARE,
      region: row.region,
      sizeGib: SHARE_GIB,
    });
    await ctx.runMutation(
      allocatedReference,
      answer.status === "created" && shareIdPattern.test(answer.shareId)
        ? { lease, shareId: answer.shareId }
        : { lease, reason: answer.status === "refused" ? answer.reason : "DigitalOcean answered no share ID" },
    );
  },
});

/**
 * Records the share the lease created and has the lease wait for it to be ready; for a lease that has ended meanwhile,
 * starts its removal at once. A creation that answered no ID may still have made a share, so the lease removes one by its
 * name, which finds nothing if nothing was made, and ends as failed. An ID that comes after the creation was taken as
 * lost is kept: a removal by name still running goes on by the ID, and one that already found nothing starts again, by
 * the ID, since the share was made after it looked.
 */
export const allocated = internalMutation({
  args: { lease: v.id("computeMirrorLeases"), shareId: v.optional(v.string()), reason: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { lease } = args;
    const maybeShareId = Option.fromUndefinedOr(args.shareId);
    const row = await leaseNamed(ctx, lease);
    if (row.share !== "creating") {
      if (Option.isNone(maybeShareId) || Option.isSome(Option.fromUndefinedOr(row.shareId))) return;
      if (row.share === "removing") await ctx.db.patch(lease, { shareId: maybeShareId.value });
      if (row.share === "removed") {
        await ctx.db.patch(lease, {
          share: "removing",
          shareId: maybeShareId.value,
          reason: "the creation answered after its share was taken as lost, so the share is removed by its ID",
        });
        await ctx.scheduler.runAfter(0, removalTickReference, { lease });
      }
      return;
    }
    if (Option.isNone(maybeShareId)) {
      await ctx.db.patch(lease, someOf("reason", Option.fromUndefinedOr(args.reason)));
      await startRemoval(ctx, row);
      await endLease(ctx, lease, "failed");
      return;
    }
    await ctx.db.patch(lease, { share: "created", shareId: maybeShareId.value });
    if (row.active) await ctx.scheduler.runAfter(0, readinessTickReference, { lease });
    else await startRemoval(ctx, { ...row, share: "created", shareId: maybeShareId.value });
  },
});

/**
 * Thirty-two minutes after `begin`, when the action that creates the share can no longer be running: a creation that still
 * hasn't answered (its action died, or never returned) is taken as lost. Whatever it made is removed by its name, and the
 * lease ends as failed.
 */
export const allocationLost = internalMutation({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = await leaseNamed(ctx, lease);
    if (row.share !== "creating") return;
    await ctx.db.patch(lease, { reason: "the share's creation never answered, so the share is removed by its name" });
    await startRemoval(ctx, row);
    await endLease(ctx, lease, "failed");
  },
});

/**
 * One check of whether the new share is ready: schedules the next check, 20 seconds on, before it asks, so a check that
 * throws or never answers is followed by another. After 45 checks it ends the lease as failed, which removes the share.
 */
export const readinessTick = internalMutation({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = await leaseNamed(ctx, lease);
    if (!row.active || row.share !== "created") return;
    const readyChecks = row.readyChecks + 1;
    if (readyChecks > READY_CHECKS) {
      await ctx.db.patch(lease, { reason: "DigitalOcean didn't say the share was ready within 15 minutes" });
      await endLease(ctx, lease, "failed");
      return;
    }
    await ctx.db.patch(lease, { readyChecks });
    await ctx.scheduler.runAfter(READY_RETRY_MS, readinessTickReference, { lease });
    await ctx.scheduler.runAfter(0, awaitReadyReference, { lease });
  },
});

/** Asks DigitalOcean whether the lease's new share is ready, and records the answer. */
export const awaitReady = internalAction({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = readLease(await ctx.runQuery(leaseReference, { lease }));
    const maybeShareId = Option.fromUndefinedOr(row.shareId);
    if (!row.active || row.share !== "created" || Option.isNone(maybeShareId)) return;
    const found = await ctx.runAction(digitalOcean().filesystems.getExact, {
      connection: connectorConnection(),
      caller,
      id: MIRROR_SHARE,
      shareId: maybeShareId.value,
    });
    if (found.status === "found" && found.ready && found.shareId === maybeShareId.value && found.region === row.region) {
      await ctx.runMutation(readinessReference, { lease, outcome: "ready" });
      return;
    }
    const reason =
      found.status === "found" ? "DigitalOcean says the share isn't ready yet" : found.status === "missing" ? "DigitalOcean has no such share" : found.reason;
    await ctx.runMutation(readinessReference, { lease, outcome: "wait", reason });
  },
});

/** Binds the ready share to `mirrors`, pinned to its ID, and raises the budget to 2; or records why it isn't ready yet. */
export const readiness = internalMutation({
  args: { lease: v.id("computeMirrorLeases"), outcome: v.union(v.literal("ready"), v.literal("wait")), reason: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { lease, outcome } = args;
    const row = await leaseNamed(ctx, lease);
    const maybeShareId = Option.fromUndefinedOr(row.shareId);
    if (!row.active || row.share !== "created" || Option.isNone(maybeShareId)) return;
    if (outcome === "wait") {
      await ctx.db.patch(lease, someOf("reason", Option.fromUndefinedOr(args.reason)));
      return;
    }
    await ctx.runMutation(bind, {
      workflow,
      resource: "mirrors",
      provider: "compute",
      type: "filesystem",
      connection: poolConnection(),
      instance: MIRROR_SHARE,
      immutableId: maybeShareId.value,
    });
    await ctx.runMutation(platform.workflows.setBudgets, { workflow, budgets: ON });
    await ctx.db.patch(lease, { share: "ready", readyAt: Date.now() });
  },
});

/** Whether a machine of the mirror check is starting or running. */
export const machinesLive = internalQuery({ args: {}, returns: v.boolean(), handler: (ctx) => areMachinesLive(ctx) });

/**
 * One try at removing the lease's share: schedules the next try before it makes this one, a minute on for the first 30
 * tries and an hour on after, so a try that throws or never answers is followed by another. Only a confirmed removal
 * stops it; until then the lease shows how many tries were made, when the next is, and why the last one didn't remove it.
 */
export const removalTick = internalMutation({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = await leaseNamed(ctx, lease);
    if (row.share !== "removing") return;
    const removalAttempts = row.removalAttempts + 1;
    const nextMs = removalAttempts < FAST_REMOVALS ? REMOVAL_RETRY_MS : SLOW_REMOVAL_MS;
    const nextRemoval = await ctx.scheduler.runAfter(nextMs, removalTickReference, { lease });
    await ctx.db.patch(lease, { removalAttempts, nextRemoval, nextRemovalAt: Date.now() + nextMs });
    await ctx.scheduler.runAfter(0, removeShareReference, { lease });
  },
});

/**
 * Removes the lease's share once no machine of the mirror check is live, and checks that DigitalOcean no longer has it:
 * by the ID its creation returned, or, when none came back, by its exact name. The grant names only this share, and
 * `begin` refuses while an earlier one is outstanding, so a share of that name is this lease's own.
 */
export const removeShare = internalAction({
  args: { lease: v.id("computeMirrorLeases") },
  handler: async (ctx, { lease }) => {
    const row = readLease(await ctx.runQuery(leaseReference, { lease }));
    if (row.share !== "removing") return;
    const wait = (reason: string) => ctx.runMutation(removalReference, { lease, outcome: "wait", reason });
    const gone = () => ctx.runMutation(removalReference, { lease, outcome: "removed" });
    if (Schema.decodeUnknownSync(Schema.Boolean)(await ctx.runQuery(machinesLiveReference, {}))) {
      await wait(`a machine of ${workflow} is still live`);
      return;
    }
    const filesystems = digitalOcean().filesystems;
    const maybeShareId = Option.fromUndefinedOr(row.shareId);
    if (Option.isSome(maybeShareId)) {
      const target = { connection: connectorConnection(), caller, id: MIRROR_SHARE, shareId: maybeShareId.value };
      const removed = await ctx.runAction(filesystems.removeExact, target);
      if (removed.status === "refused") {
        await wait(removed.reason);
        return;
      }
      const after = await ctx.runAction(filesystems.getExact, target);
      await (after.status === "missing" ? gone() : wait(after.status === "refused" ? after.reason : "DigitalOcean still lists the share after its removal"));
      return;
    }
    const byName = { connection: connectorConnection(), caller, id: MIRROR_SHARE };
    const removed = await ctx.runAction(filesystems.remove, byName);
    if (removed.status === "refused" || removed.status === "personNeeded") {
      await wait(removed.reason);
      return;
    }
    if (removed.status === "missing") {
      await gone();
      return;
    }
    // A second removal by the name finds no share once the first has gone.
    const after = await ctx.runAction(filesystems.remove, byName);
    await (after.status === "missing" ? gone() : wait("DigitalOcean still lists a share of that name after its removal"));
  },
});

/** Records a try's outcome: the share is gone, which cancels the next try, or why it isn't yet. */
export const removal = internalMutation({
  args: { lease: v.id("computeMirrorLeases"), outcome: v.union(v.literal("removed"), v.literal("wait")), reason: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { lease, outcome } = args;
    const row = await leaseNamed(ctx, lease);
    if (row.share !== "removing") return;
    if (outcome === "wait") {
      await ctx.db.patch(lease, someOf("reason", Option.fromUndefinedOr(args.reason)));
      return;
    }
    const maybeNext = Option.fromUndefinedOr(row.nextRemoval);
    if (Option.isSome(maybeNext)) await ctx.scheduler.cancel(maybeNext.value);
    await ctx.db.patch(lease, { share: "removed", removedAt: Date.now() });
  },
});

/** Ends the lease `lease` the deploy job began, as `checked` or `failed`. Safe to repeat: a lease ends once. */
export const end = internalMutation({
  args: { lease: v.id("computeMirrorLeases"), endedAs: v.union(v.literal("checked"), v.literal("failed")) },
  returns: leaseView,
  handler: (ctx, args) => endLease(ctx, args.lease, args.endedAs),
});

/** The lease's own scheduled end, 45 minutes after `begin`, which needs no job. */
export const expire = internalMutation({
  args: { lease: v.id("computeMirrorLeases") },
  returns: leaseView,
  handler: (ctx, args) => endLease(ctx, args.lease, "expired"),
});

/**
 * The newest lease the job `requestedBy` began, as it stands: what a job whose reply to `begin` was lost reads, so that it
 * can still end the lease at once instead of leaving it to its expiry.
 */
export const leaseOfRequest = internalQuery({
  args: { requestedBy: v.string() },
  returns: v.union(leaseView, v.object({ status: v.literal("none") })),
  handler: async (ctx, { requestedBy }) => {
    const recent = await ctx.db.query("computeMirrorLeases").withIndex("by_creation_time").order("desc").take(32);
    return Option.match(
      Arr.findFirst(recent, (row) => row.requestedBy === requestedBy),
      { onNone: () => ({ status: "none" as const }), onSome: viewOf },
    );
  },
});

/** The lease `lease` as it stands, for the run's report. */
export const lease = internalQuery({
  args: { lease: v.id("computeMirrorLeases") },
  returns: leaseView,
  handler: (ctx, args) => leaseNamed(ctx, args.lease).then(viewOf),
});

/** Every `mirror.json` the mirror check's steps stored for the task `task`, oldest first, among the 256 newest files. */
export const mirrorFiles = internalQuery({
  args: { task: v.string() },
  returns: v.array(v.object({ ref: v.id("_storage"), device: v.string(), writtenAt: v.number() })),
  handler: async (ctx, { task }) => {
    const newest = await ctx.db.query("workerFiles").withIndex("by_written_at").order("desc").take(256);
    return Arr.reverse(
      newest
        .filter((file) => file.workflow === workflow && file.task === task && file.name === "mirror.json")
        .map(({ ref, device, writtenAt }) => ({ ref, device, writtenAt })),
    );
  },
});

const FetchReport = Schema.Struct({
  worker: Schema.String,
  commit: Schema.String,
  enteredAt: Schema.Number,
  mirrorPackKib: Schema.Number,
  freshCloneMs: Schema.Number,
});
const ReadReport = Schema.Struct({ worker: Schema.String, commit: Schema.String, write: Schema.Unknown });
const decodeFetch = Schema.decodeUnknownOption(Schema.fromJsonString(FetchReport));
const decodeRead = Schema.decodeUnknownOption(Schema.fromJsonString(ReadReport));
const report = v.union(
  v.object({
    step: v.literal("fetchFromMirror"),
    writtenAt: v.number(),
    worker: v.string(),
    commit: v.string(),
    enteredAt: v.number(),
    mirrorPackKib: v.number(),
    freshCloneMs: v.number(),
  }),
  v.object({ step: v.literal("readFromMirror"), writtenAt: v.number(), worker: v.string(), commit: v.string(), refusedWrite: v.boolean() }),
  v.object({ step: v.literal("unreadable"), writtenAt: v.number() }),
);

/**
 * What each step of the task `task` kept in `mirror.json`, oldest first, with only the fields the run reports: the fetch's
 * commit, when its step started, the mirror's size and a fresh clone's time; the read's commit and whether a write was
 * refused. A file that holds neither is `unreadable`.
 */
export const reports = internalAction({
  args: { task: v.string() },
  returns: v.array(report),
  handler: async (ctx, { task }) => {
    const files = await ctx.runQuery(mirrorFilesReference, { task });
    const read: Array<Infer<typeof report>> = [];
    for (const { ref, writtenAt } of files) {
      const maybeBlob = Option.fromNullOr(await ctx.storage.get(ref));
      const text = Option.isSome(maybeBlob) ? await maybeBlob.value.text() : "";
      const maybeFetch = decodeFetch(text);
      const maybeRead = decodeRead(text);
      if (Option.isSome(maybeFetch)) read.push({ step: "fetchFromMirror", writtenAt, ...maybeFetch.value });
      else if (Option.isSome(maybeRead))
        read.push({
          step: "readFromMirror",
          writtenAt,
          worker: maybeRead.value.worker,
          commit: maybeRead.value.commit,
          refusedWrite: maybeRead.value.write === "EROFS",
        });
      else read.push({ step: "unreadable", writtenAt });
    }
    return read;
  },
});
