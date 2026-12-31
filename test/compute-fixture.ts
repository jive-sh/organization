import { afterEach, beforeEach, expect } from "bun:test";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import * as tasks from "@jive-sh/workflow-platform/component/tasks.ts";
import * as worker from "@jive-sh/workflow-platform/component/worker.ts";
import * as workflows from "@jive-sh/workflow-platform/component/workflows.ts";
import { convexTest } from "convex-test";
import { defineSchema, internalActionGeneric, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { type Infer, v } from "convex/values";
import { Array, Option, Record } from "effect";
import { sessionModules, workerClient } from "./sessions";
import { SESSION_SYNC_SECRET_VARIABLE } from "jive-abstract-organization/app/index.js";
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows";
import { compute } from "jive-resource-provider-compute";
import manifest from "../package.json";
import * as computeLauncher from "../dist/convex/computeLauncher";
import schema from "../dist/convex/schema";
import * as workers from "../dist/convex/workers";
import * as installation from "../dist/convex/workflows";
import { NOTHING } from "./answers";

/**
 * The generated launcher and the installed workflows, on a fake DigitalOcean connector. Only the provider is simulated:
 * the worker uses the session the launcher handed to the connector, and nothing leaves this process.
 */

export const take = makeFunctionReference<"mutation">("workers:take");
export const claim = makeFunctionReference<"mutation">("computeLauncher:claim");
export const workerPool = Option.getOrThrow(Array.findFirst(manifest.jive.organization.namedResources, (entry) => entry.name === "computeCheckWorkers"));
export const MOUNT = "computeDigitalOcean";
/** The pool's connection as the deploy binds it: `digitalocean.<id>` on the connector mounted as computeDigitalOcean. */
export const localConnection = workerPool.connector.slice("digitalocean.".length);
export const connection = `${MOUNT}:${localConnection}`;
export const pool = "jive-compute-test";
const siteUrl = "https://fixture.convex.site";

export const leaseMs = 60_000;

export const registration = {
  graph: computeCheck.graph,
  package: { name: "jive-agentic-workflow-compute-check", version: manifest.dependencies["jive-agentic-workflow-compute-check"] },
};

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

/** The organization with compute active and the manifest's bindings made, as a deploy leaves it. */
export async function fixture() {
  const sessions = new Map<string, string>();
  /** What the launcher asked the connector to create, by worker. */
  const specs = new Map<string, Infer<typeof compute.resourceTypes.worker.spec>>();
  const t = convexTest(schema, {
    ...sessionModules,
    "./app/_generated/api.ts": async () => ({}),
    "./app/workers.ts": async () => workers,
    "./app/workflows.ts": async () => installation,
    "./app/computeLauncher.ts": async () => computeLauncher,
  });
  t.registerComponent("computeCheck", platformSchema, {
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
        handler: () => [
          {
            connection: localConnection,
            account: { id: "team", name: "Team" },
            expiresAt: NOTHING,
            resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })),
          },
        ],
      }),
      allow: mutationGeneric({
        args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(grantValidator) },
        handler: (_, args) => {
          expect(args).toMatchObject({ organization: "jive-sh", connection: localConnection, holder: "workflow:computeCheck" });
          expect(args.grants).toEqual([{ resourceType: "worker", permission: "run", instance: pool }]);
          permissions.set(args.holder, ["run"]);
        },
      }),
    }),
    "./connector/workers.ts": async () => ({
      createBound: internalActionGeneric({
        args: { ...bound, spec: compute.resourceTypes.worker.spec },
        handler: (_, { spec, id, caller }) => {
          const name = id + "/" + spec.name;
          expect(spec.pool).toBe(id);
          expect(spec.environment).toMatchObject({ JIVE_WORKER_ID: name, JIVE_WORKFLOW: "computeCheck" });
          expect(permitted(caller.holder)).toEqual(["run"]);
          expect(spec.filesystems).toEqual([]);
          if (creators.has(name) && !owns(caller.holder, name)) return { status: "refused", reason: "different creator" };
          sessions.set(name, Option.getOrThrow(Record.get(spec.environment, "JIVE_ORG_SESSION_TOKEN")));
          specs.set(name, spec);
          creators.set(name, caller.holder);
          lifecycle.push("createBound " + name);
          return { status: "ready", resource: resourceOf(name, false) };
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
  await t.run(async (ctx) => {
    await ctx.db.insert("computePreparation", { organization: "jive-sh", mount: MOUNT, active: true, workerScopedPool: pool });
  });
  for (const entry of manifest.jive.organization.resources) {
    expect(entry).toEqual({ workflow: "computeCheck", resource: "machines", name: workerPool.name });
    await t.mutation(makeFunctionReference<"mutation">("workflows:bindResources"), {
      workflow: entry.workflow,
      bindings: [{ resource: entry.resource, provider: workerPool.provider, type: workerPool.resourceType, connection, instance: workerPool.id }],
    });
  }
  return Object.assign(t, { lifecycle, sessions, specs });
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Use the session delivered to this machine by the real launcher. */
export const machine = (t: Fixture, id: string) =>
  workerClient(t, {
    sessionToken: Option.getOrThrow(Option.fromUndefinedOr(t.sessions.get(id))),
  });
