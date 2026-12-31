import { afterEach, beforeEach, expect } from "bun:test";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as worker from "@jive-sh/workflow-platform/component/worker.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { convexTest } from "convex-test";
import { defineSchema, internalActionGeneric, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { type Infer, v } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import { sessionModules, workerClient } from "./sessions";
import { SESSION_SYNC_SECRET_VARIABLE } from "jive-abstract-organization/app/index.js";
import { computeMountCheck } from "jive-agentic-workflow-compute-check/workflows";
import { compute } from "jive-resource-provider-compute";
import manifest from "../package.json";
import * as computeAlwaysCheck from "../dist/convex/computeAlwaysCheck";
import * as computeLauncher from "../dist/convex/computeLauncher";
import * as computeMirrorCheck from "../dist/convex/computeMirrorCheck";
import * as computeProof from "../dist/convex/computeProof";
import { platformOf } from "../dist/convex/platform";
import schema from "../dist/convex/schema";
import * as workers from "../dist/convex/workers";
import * as installation from "../dist/convex/workflows";
import { NOTHING } from "./answers";

/**
 * The installed launcher, workflows and proof, on a fake DigitalOcean connector. Only the provider is simulated: the
 * worker uses the session the launcher handed to the connector, and nothing leaves this process.
 */

export const workflow = "computeMountCheck";
export const component = platformOf(workflow);
export const take = makeFunctionReference<"mutation">("workers:take");
export const claim = makeFunctionReference<"mutation">("computeLauncher:claim");
export const workerPool = Option.getOrThrow(Array.findFirst(manifest.jive.organization.namedResources, (entry) => entry.name === "computeCheckWorkers"));
export const connection = workerPool.connection;
export const MOUNT = "computeDigitalOcean";
export const localConnection = connection.slice(`${MOUNT}:`.length);
export const pool = "jive-compute-test";
export const share = `${pool}/data`;
const siteUrl = "https://fixture.convex.site";

export const leaseMs = 60_000;
/** The one share the git mirror proof creates, the GitHub connection its `source` is read through, and that repository. */
export const mirrorShare = "jive-compute-test/compute-mirror-temporary";
export const githubConnection = "k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const SOURCE = "jive-sh/workflow-platform";

/**
 * What the fake DigitalOcean connector does with the mirror proof's share, which a test may change before it runs: what
 * a creation answers ("lost" makes the share and then throws, as an action that dies before its answer is kept does;
 * "unanswered" throws before it makes one, as a creation that answers only later does),
 * how many reads say a new share isn't ready yet, how many reads and removals by ID throw, and how many removals it
 * refuses. `calls` records each filesystem call, and `githubGrants` each grant set `source`'s holder got.
 */
export interface MirrorShares {
  creation: "created" | "refused" | "lost" | "unanswered";
  notReadyReads: number;
  readThrows: number;
  removalThrows: number;
  removalRefusals: number;
  readonly live: Map<string, { readonly region: string; reads: number }>;
  readonly calls: Array<string>;
  readonly githubGrants: Array<ReadonlyArray<string>>;
}

export const begin = makeFunctionReference<"mutation">("computeProof:begin");
export const submit = makeFunctionReference<"mutation">("computeProof:submit");
export const disable = makeFunctionReference<"mutation">("computeProof:disable");
export const finish = makeFunctionReference<"mutation">("computeProof:finish");
export const resourceCall = makeFunctionReference<"action">("workers:resourceCall");
export const complete = makeFunctionReference<"mutation">("workers:complete");
export const reservedShareId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
export const createdShareId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
export const vpcId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
export const owner = { fixture: "proof-0123456789abcdef0123456789abcdef" };
export const identity = { ...owner, account: "team", ownership: "reserved", region: "nyc2", job: "42-1" };
export const submission = { ...owner, share: { status: "found" as const, shareId: reservedShareId, region: "nyc2", vpcIds: [vpcId], ready: true as const } };
export const plan = { ...identity, reservedShareId, binding: { workflow, resource: "inputs", connection, instance: share } };

export const registration = {
  graph: computeMountCheck.graph,
  package: { name: "jive-agentic-workflow-compute-check", version: manifest.dependencies["jive-agentic-workflow-compute-check"] },
};

/** The step a machine took, as the organization answers it. */
const Taken = Schema.Struct({ run: Schema.String, step: Schema.String, task: Schema.Struct({ id: Schema.String }) });

const grantValidator = v.object({ resourceType: v.string(), permission: v.string(), instance: v.string(), immutableId: v.optional(v.string()) });

export function configureComputeSessions() {
  process.env["CONVEX_SITE_URL"] = siteUrl;
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
  process.env[SESSION_SYNC_SECRET_VARIABLE] = crypto.randomUUID();
}

/** Nothing is kept of the environment a test changes. */
export function withComputeSessions() {
  const names = ["CONVEX_SITE_URL", "CONVEX_CLOUD_URL", SESSION_SYNC_SECRET_VARIABLE];
  const before = Record.getSomes(Record.fromEntries(names.map((name) => [name, Option.fromUndefinedOr(process.env[name])])));
  beforeEach(configureComputeSessions);
  afterEach(() => {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, before);
  });
}

export async function fixture({
  withProofBindings,
  attachments,
  proofGrants,
}: {
  /** Whether the proof's input is bound to the share from the start. */
  readonly withProofBindings: boolean;
  readonly attachments: ReadonlyArray<string>;
  /** Filled with each set of permissions the proof's workflow is granted. */
  readonly proofGrants: Array<ReadonlyArray<string>>;
}) {
  const sessions = new Map<string, string>();
  /** What the launcher asked the connector to create, by worker. */
  const specs = new Map<string, Infer<typeof compute.resourceTypes.worker.spec>>();
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/computeProof.ts": async () => computeProof,
    "./app/computeAlwaysCheck.ts": async () => computeAlwaysCheck,
    "./app/computeMirrorCheck.ts": async () => computeMirrorCheck,
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
    "./app/computeLauncher.ts": async () => computeLauncher,
  });
  for (const name of [workflow, "computeCheck", "computeAlwaysCheck", "computeMirrorCheck"])
    t.registerComponent(name, platformSchema, {
      "./platform/_generated/api.ts": async () => ({}),
      "./platform/tasks.ts": async () => tasks,
      "./platform/worker.ts": async () => worker,
      "./platform/workflows.ts": async () => workflows,
    });
  const lifecycle = Array.empty<string>();
  const permissions = new Map<string, ReadonlyArray<string>>();
  const creators = new Map<string, string>();
  const bound = {
    connection: v.literal(localConnection),
    id: v.literal(pool),
    caller: v.object({ organization: v.literal("jive-sh"), holder: v.string() }),
  };
  const lookup = { ...bound, worker: v.string() };
  const resourceOf = (name: string, ended: boolean) => ({
    id: name,
    pool,
    name: name.slice(pool.length + 1),
    state: ended ? "succeeded" : "running",
    output: NOTHING,
    machines: 1,
    createdAt: 1,
    ...(ended ? { exitCode: 0, endedAt: 2 } : { exitCode: NOTHING, endedAt: NOTHING }),
  });
  const permitted = (holder: string) => Option.getOrElse(Option.fromUndefinedOr(permissions.get(holder)), () => Array.empty<string>());
  const owns = (holder: string, name: string) =>
    name.startsWith(pool + "/") && Option.contains(Option.fromUndefinedOr(creators.get(name)), holder) && permitted(holder).includes("run");
  const placement = { region: "nyc2", vpcId, available: true };
  const shares: MirrorShares = {
    creation: "created",
    notReadyReads: 0,
    readThrows: 0,
    removalThrows: 0,
    removalRefusals: 0,
    live: new Map(),
    calls: [],
    githubGrants: [],
  };
  const filesystemCall = {
    connection: v.literal(localConnection),
    id: v.literal(mirrorShare),
    caller: v.object({ organization: v.literal("jive-sh"), holder: v.literal("repository:1477074706") }),
  };
  t.registerComponent(MOUNT, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: () => [
          { provider: "compute", type: "worker", permissions: ["run"] },
          { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
        ],
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () =>
          attachments.map((one) => ({
            connection: one,
            account: { id: "team", name: "Team" },
            expiresAt: NOTHING,
            resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })),
          })),
      }),
      allow: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(grantValidator) },
        handler: (_, args) => {
          expect(args.connection).toBe(localConnection);
          expect(args.organization).toBe("jive-sh");
          expect(["workflow:computeCheck", "workflow:computeAlwaysCheck", "workflow:computeMountCheck", "workflow:computeMirrorCheck"]).toContain(args.holder);
          const mounts = args.holder === "workflow:computeMountCheck" && args.grants.length === 2;
          const mirrors = args.holder === "workflow:computeMirrorCheck" && args.grants.length === 2;
          const expected = [
            { resourceType: "worker", permission: "run", instance: pool },
            ...(mounts ? [{ resourceType: "filesystem", permission: "mount", instance: share, immutableId: reservedShareId }] : []),
            ...(mirrors ? [{ resourceType: "filesystem", permission: "mount", instance: mirrorShare, immutableId: createdShareId }] : []),
          ];
          const declared = args.grants.map((grant) => grant.permission).sort();
          permissions.set(args.holder, declared);
          if (args.holder === "workflow:computeMountCheck") proofGrants.push(declared);
          expect(args.grants).toHaveLength(expected.length);
          for (const grant of expected) expect(args.grants).toContainEqual(grant);
        },
      }),
    }),
    "./connector/filesystems.ts": async () => ({
      createFresh: internalActionGeneric({
        args: { ...filesystemCall, region: v.string(), sizeGib: v.number() },
        handler: (_, { region, sizeGib }) => {
          shares.calls.push(`createFresh ${region} ${sizeGib}`);
          if (shares.creation === "refused") return { status: "refused", reason: "DigitalOcean has no NFS in that region" };
          if (shares.creation === "unanswered") throw new Error("DigitalOcean hasn't answered yet");
          shares.live.set(createdShareId, { region, reads: 0 });
          if (shares.creation === "lost") throw new Error("the action died before its answer was kept");
          return { status: "created", shareId: createdShareId, region };
        },
      }),
      getExact: internalActionGeneric({
        args: { ...filesystemCall, shareId: v.string() },
        handler: (_, { shareId }) => {
          shares.calls.push(`getExact ${shareId}`);
          if (shares.readThrows > 0) {
            shares.readThrows -= 1;
            throw new Error("DigitalOcean didn't answer");
          }
          return Option.match(Option.fromUndefinedOr(shares.live.get(shareId)), {
            onNone: () => ({ status: "missing" }),
            onSome: (one) => {
              one.reads += 1;
              return { status: "found", shareId, region: one.region, vpcIds: [vpcId], ready: one.reads > shares.notReadyReads };
            },
          });
        },
      }),
      removeExact: internalActionGeneric({
        args: { ...filesystemCall, shareId: v.string() },
        handler: (_, { shareId }) => {
          shares.calls.push(`removeExact ${shareId}`);
          if (shares.removalThrows > 0) {
            shares.removalThrows -= 1;
            throw new Error("DigitalOcean didn't answer");
          }
          if (shares.removalRefusals > 0) {
            shares.removalRefusals -= 1;
            return { status: "refused", reason: "DigitalOcean is busy" };
          }
          return shares.live.delete(shareId) ? { status: "removed" } : { status: "missing" };
        },
      }),
      // By the share's exact name, as the connector's `remove` does: the one share of that name, whatever its ID.
      remove: internalActionGeneric({
        args: filesystemCall,
        handler: (_, { id }) => {
          shares.calls.push(`remove ${id}`);
          const named = [...shares.live.keys()];
          for (const shareId of named) shares.live.delete(shareId);
          return named.length > 0 ? { status: "removed" } : { status: "missing" };
        },
      }),
    }),
    "./connector/workers.ts": async () => ({
      createBound: internalActionGeneric({
        args: { ...bound, spec: compute.resourceTypes.worker.spec },
        handler: (_, { spec, id, caller }) => {
          const name = id + "/" + spec.name;
          const mounted = caller.holder === "workflow:computeMountCheck";
          expect(spec.pool).toBe(id);
          expect(spec.environment).toMatchObject({ JIVE_WORKER_ID: name, JIVE_WORKFLOW: caller.holder.slice("workflow:".length) });
          expect(permitted(caller.holder)).toEqual(mounted ? ["mount", "run"] : ["run"]);
          if (mounted) {
            expect(spec.filesystems).toMatchObject([{ filesystem: share, path: "/mnt/compute-check" }]);
            for (const filesystem of spec.filesystems) {
              expect(filesystem).not.toHaveProperty("immutableId");
              const isReadOnly = Option.contains(Option.fromUndefinedOr(filesystem.readOnly), true);
              expect(Option.contains(Record.get(spec.environment, "JIVE_COMPUTE_STEP"), "onMountedMachine")).toBe(isReadOnly);
            }
          } else expect(spec.filesystems).toEqual([]);
          if (creators.has(name) && !owns(caller.holder, name)) return { status: "refused", reason: "different creator" };
          sessions.set(name, Option.getOrThrow(Record.get(spec.environment, "JIVE_ORG_SESSION_TOKEN")));
          specs.set(name, spec);
          creators.set(name, caller.holder);
          lifecycle.push("createBound " + name);
          return { status: "ready", resource: resourceOf(name, false) };
        },
      }),
      getPlacement: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker: name }) => {
          expect(caller.holder).toBe("workflow:computeMountCheck");
          lifecycle.push("getPlacement " + name);
          if (!owns(caller.holder, name) || !placement.available) return { status: "missing" };
          return { status: "found", dropletId: 10, region: placement.region, vpcId: placement.vpcId };
        },
      }),
      getBound: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker: name }) => {
          if (!owns(caller.holder, name)) return { status: "refused", reason: "different creator" };
          lifecycle.push("getBound " + name);
          return { status: "found", resource: resourceOf(name, true) };
        },
      }),
      removeBound: internalActionGeneric({
        args: lookup,
        handler: (_, { caller, worker: name }) => {
          if (!owns(caller.holder, name)) return { status: "refused", reason: "different creator" };
          lifecycle.push("removeBound " + name);
          creators.delete(name);
          return { status: "removed" };
        },
      }),
    }),
  });
  // A GitHub connector, for the mirror proof's `source`: it provides git-host repositories and records each grant.
  t.registerComponent("github", defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: () => [
          {
            connection: githubConnection,
            account: { id: "jive-sh", name: "jive-sh" },
            expiresAt: NOTHING,
            resources: [{ provider: "git-host", resourceType: "repository" }],
          },
        ],
      }),
      allow: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(grantValidator) },
        handler: (_, args) => {
          expect(args).toMatchObject({ organization: "jive-sh", connection: githubConnection, holder: "workflow:computeMirrorCheck" });
          shares.githubGrants.push(args.grants.map((grant) => `${grant.permission} ${grant.resourceType} ${grant.instance}`));
        },
      }),
    }),
  });
  await t.run(async (ctx) => {
    await ctx.db.insert("computePreparation", { organization: "jive-sh", mount: MOUNT, active: true, workerScopedPool: pool });
  });
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  for (const entry of manifest.jive.organization.resources) {
    expect(entry).toMatchObject({ provider: "compute", name: workerPool.name, resource: "machines", type: "worker" });
    await t.mutation(bind, {
      workflow: entry.workflow,
      resource: entry.resource,
      provider: entry.provider,
      type: entry.type,
      connection,
      instance: workerPool.instance,
    });
  }
  if (withProofBindings) await t.mutation(bind, { workflow, resource: "inputs", connection, instance: share, immutableId: reservedShareId });
  return Object.assign(t, { lifecycle, placement, sessions, specs, shares });
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
/** The proof begins with nothing bound to its input. */
export const unbound = () => fixture({ withProofBindings: false, attachments: [localConnection], proofGrants: [] });

/** Use the session delivered to this machine by the real launcher. */
export const machine = (t: Fixture, id: string) =>
  workerClient(t, {
    sessionToken: Option.getOrThrow(Option.fromUndefinedOr(t.sessions.get(id))),
  });

/** Has the launcher start the machine of the proof's next step, and the machine take the step. */
export async function startStep(t: Fixture, { task, step }: { readonly task: string; readonly step: string }) {
  // One scheduler turn clears the previous machine before the next may reserve the slot.
  await t.mutation(claim, { workflow, refreshOnly: true });
  await t.finishAllScheduledFunctions(() => {});
  await t.mutation(claim, { workflow });
  await t.finishAllScheduledFunctions(() => {});
  // A provider can deliver the worker before the next observation transitions it to running.
  const row = Option.getOrThrow(
    Option.fromNullOr(
      await t.run((ctx) =>
        ctx.db
          .query("computeLaunches")
          .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", "starting"))
          .unique(),
      ),
    ),
  );
  const assignment = Option.getOrThrow(Option.fromUndefinedOr(row.assignment));
  const assignmentIdentity = Option.getOrThrow(Option.fromUndefinedOr(assignment.identity));
  expect(Option.contains(Option.fromUndefinedOr(row.awaitingCreate), true)).toBe(false);
  expect(assignment.machine.filesystems).toHaveLength(1);
  for (const filesystem of assignment.machine.filesystems) expect(filesystem).not.toHaveProperty("immutableId");
  const signed = machine(t, row.worker);
  const taken = Schema.decodeUnknownSync(Taken)(await signed.mutation(take, { steps: [{ workflow, step }], leaseMs }));
  expect(taken).toMatchObject({ task: { id: task }, step });
  return { worker: row.worker, assignmentIdentity, signed, run: taken.run };
}
