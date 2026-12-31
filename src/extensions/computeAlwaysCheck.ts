import {
  internalMutationGeneric,
  internalQueryGeneric,
  type DataModelFromSchemaDefinition,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { computeScope } from "./computeScope";
import { platformOf } from "./platform";
import { internalReference } from "./references";
import type schema from "./schema";

/**
 * The lease of the always check: `computeAlwaysCheck` keeps one machine at all times (`keepWarm: { kind: "always" }`), and
 * starts none while its CPU budget is 0, the budget its first registration takes from its graph and every later one keeps.
 * `begin` raises the budget to 1 for one lease and schedules that lease's `expire` in the same transaction, so the budget
 * goes back to 0 45 minutes later even if the deploy job that began it never runs again. `end` and `expire` set it back to
 * 0 for their own lease only, once. Every function here is internal: only the deployment's key, which the deploy job
 * holds, reaches them.
 */

type Model = DataModelFromSchemaDefinition<typeof schema>;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric;
type Reader = Pick<GenericQueryCtx<Model>, "db">;
type Writer = Pick<GenericMutationCtx<Model>, "db" | "runMutation" | "scheduler">;
type Lease = Model["computeAlwaysLeases"]["document"];

const workflow = "computeAlwaysCheck";
const pool = computeScope.workerScopedPool;
const platform = platformOf(workflow);
/** Long enough for a machine to start, renew its session about 25 minutes later, take a task and be removed. */
const LEASE_MS = 45 * 60_000;
const OFF = { agents: 0, cpu: 0 };
const ON = { agents: 0, cpu: 1 };
const expireReference = internalReference<"mutation">("computeAlwaysCheck:expire");

const endedAs = v.union(v.literal("checked"), v.literal("failed"), v.literal("expired"));
const leaseView = v.object({
  lease: v.id("computeAlwaysLeases"),
  active: v.boolean(),
  startedAt: v.number(),
  expiresAt: v.number(),
  endedAt: v.optional(v.number()),
  endedAs: v.optional(endedAs),
});

const viewOf = (row: Lease): Infer<typeof leaseView> => ({
  lease: row._id,
  active: row.active,
  startedAt: row.startedAt,
  expiresAt: row.expiresAt,
  ...Option.match(Option.fromUndefinedOr(row.endedAt), { onNone: () => ({}), onSome: (endedAt) => ({ endedAt }) }),
  ...Option.match(Option.fromUndefinedOr(row.endedAs), { onNone: () => ({}), onSome: (endedAs) => ({ endedAs }) }),
});

const maybeActiveLease = async (ctx: Reader) =>
  Option.fromNullOr(
    await ctx.db
      .query("computeAlwaysLeases")
      .withIndex("by_active", (q) => q.eq("active", true))
      .first(),
  );

/** The lease `lease`: its ID was made by `begin`, and a lease is never deleted. */
const leaseNamed = async (ctx: Reader, lease: Lease["_id"]) =>
  Option.getOrThrowWith(Option.fromNullOr(await ctx.db.get(lease)), () => new Error(`no lease ${lease} of the always check`));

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

/**
 * Ends the lease `lease` as `how` if it is still active: sets the budget back to 0 and records when, in one transaction.
 * A lease that has ended already is left as it is, and so is the budget, which an owner may have raised since. `expire` is
 * the lease's own scheduled call, so it cancels nothing.
 */
const endLease = async (ctx: Writer, lease: Lease["_id"], how: Infer<typeof endedAs>) => {
  const row = await leaseNamed(ctx, lease);
  if (!row.active) return viewOf(row);
  await ctx.runMutation(platform.workflows.setBudgets, { workflow, budgets: OFF });
  const maybeExpiry = Option.fromUndefinedOr(row.expiry);
  if (how !== "expired" && Option.isSome(maybeExpiry)) await ctx.scheduler.cancel(maybeExpiry.value);
  const ending = { active: false, endedAt: Date.now(), endedAs: how };
  await ctx.db.patch(row._id, ending);
  return viewOf({ ...row, ...ending });
};

/**
 * Raises the always check's CPU budget to 1 for one lease, and schedules that lease's `expire`, in one transaction.
 * Refused while another lease is active, while any machine of the pool is live, and while the budget is anything but 0:
 * an owner who raised it by hand keeps it.
 */
export const begin = internalMutation({
  args: { requestedBy: v.string() },
  returns: v.union(
    v.object({ status: v.literal("begun"), lease: v.id("computeAlwaysLeases"), expiresAt: v.number() }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: async (ctx, { requestedBy }) => {
    const refused = (reason: string) => ({ status: "refused" as const, reason });
    if (Option.isSome(await maybeActiveLease(ctx))) return refused("another lease of the always check is active");
    if (await isPoolBusy(ctx)) return refused(`a machine of ${pool} is starting or running`);
    const maybeRegistered = Option.fromNullOr(await ctx.runQuery(platform.workflows.get, { workflow }));
    if (Option.isNone(maybeRegistered)) return refused(`${workflow} isn't registered`);
    const { budgets } = maybeRegistered.value;
    if (budgets.cpu !== OFF.cpu || budgets.agents !== OFF.agents) return refused(`${workflow}'s budgets aren't 0: an owner set them`);
    const startedAt = Date.now();
    const expiresAt = startedAt + LEASE_MS;
    const lease = await ctx.db.insert("computeAlwaysLeases", { active: true, requestedBy, startedAt, expiresAt });
    const expiry = await ctx.scheduler.runAt(expiresAt, expireReference, { lease });
    await ctx.db.patch(lease, { expiry });
    await ctx.runMutation(platform.workflows.setBudgets, { workflow, budgets: ON });
    return { status: "begun" as const, lease, expiresAt };
  },
});

/** Ends the lease `lease` the deploy job began, as `checked` or `failed`. Safe to repeat: a lease ends once. */
export const end = internalMutation({
  args: { lease: v.id("computeAlwaysLeases"), endedAs: v.union(v.literal("checked"), v.literal("failed")) },
  returns: leaseView,
  handler: (ctx, args) => endLease(ctx, args.lease, args.endedAs),
});

/** The lease's own scheduled end, 45 minutes after `begin`. It ends only the lease that scheduled it. */
export const expire = internalMutation({
  args: { lease: v.id("computeAlwaysLeases") },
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
    const recent = await ctx.db.query("computeAlwaysLeases").withIndex("by_creation_time").order("desc").take(32);
    return Option.match(Option.fromUndefinedOr(recent.find((row) => row.requestedBy === requestedBy)), {
      onNone: () => ({ status: "none" as const }),
      onSome: viewOf,
    });
  },
});

/** The lease `lease` as it stands, for the check's report. */
export const lease = internalQuery({
  args: { lease: v.id("computeAlwaysLeases") },
  returns: leaseView,
  handler: (ctx, args) => leaseNamed(ctx, args.lease).then(viewOf),
});
