import { componentsGeneric, internalMutationGeneric, internalQueryGeneric } from "convex/server"
import { ConvexError, v } from "convex/values"
import { computeLauncherFunctions } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"
import { connectors, organization } from "./installed"
import { workflows } from "./installedWorkflows"

/** The packages a machine installs to run a workflow from `@jive-sh/workflow-platform`: the versions this server runs. */
const platformPackages = [
  `@jive-sh/workflow-platform@${manifest.dependencies["@jive-sh/workflow-platform"]}`,
  `convex@${manifest.dependencies.convex}`,
  `effect@${manifest.dependencies.effect}`,
]

/**
 * The compute launcher: machines on the organization's DigitalOcean connection for the workflow steps that declare a
 * compute worker resource. `launch` runs every minute (`crons.ts`); `check` and `worker` are for checking the connection.
 * Each workflow's machines are set here, so this repository decides what its workflows may cost.
 */
export const { launch, check, worker, plans, computeConnections, liveFor, launched, grantedWorkers, recordRunning, recordEnd } = computeLauncherFunctions({
  organization,
  module: "computeLauncher",
  mount: "computeDigitalOcean",
  workerModule: "workers",
  workflows,
  machines: {
    // The compute check: one small machine at a time, for at most ten minutes each.
    computeCheck: {
      machines: {
        install: [...platformPackages, `jive-agentic-workflow-compute-check@${manifest.dependencies["jive-agentic-workflow-compute-check"]}`],
        module: "jive-agentic-workflow-compute-check/workflows",
        cpus: 1,
        memoryGib: 1,
        timeoutSeconds: 600,
        network: { kind: "internet" },
        most: 1,
      },
    },
  },
  connectors: { organization, installed: connectors },
  components: componentsGeneric(),
})

const fencedPool = "jive-compute-test"

// Both legacy actions await this exact mutation before changing grants or calling create.
// Keep the old wire contract for turns which planned before this deployment.
export const recordStart = internalMutationGeneric({
  args: {
    worker: v.string(), connection: v.string(), holder: v.string(),
    workflow: v.union(v.string(), v.null()), resource: v.union(v.string(), v.null()),
    startedAt: v.number(), deadline: v.number(),
  },
  handler: async (ctx, args) => {
    if (args.worker.startsWith(`${fencedPool}/`)) {
      throw new ConvexError({ tag: "LegacyComputeStartFenced", pool: fencedPool })
    }
    await ctx.db.insert("computeLaunches", { ...args, state: "starting" })
    return null
  },
})

// A successful read identifies the staged code. No mutable switch or second reservation entry point.
export const legacyFence = internalQueryGeneric({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("computeLaunches").withIndex("by_worker", q =>
      q.gte("worker", `${fencedPool}/`).lt("worker", `${fencedPool}0`)).collect()
    return {
      organization, fencedPool, active: rows.some(row => row.state === "starting" || row.state === "running"),
      launches: rows.map(({ worker, connection, holder, workflow, resource, state, endedAt, result }) => ({
        worker, connection, holder, workflow, resource, state, endedAt: endedAt ?? null,
        refused: typeof result === "string" && result.startsWith("not started: "),
      })),
    }
  },
})
