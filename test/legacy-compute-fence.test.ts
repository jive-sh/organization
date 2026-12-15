import { expect, test } from "bun:test"
import { makeFunctionReference, getFunctionName } from "convex/server"
import { newWorkerSigningKey } from "jive-abstract-organization/app/index.js"
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows"
import { check, launch, recordEnd, recordRunning, recordStart } from "../src/convex/computeLauncher"

// Convex 1.51 keeps the registered handler on the function. Only the test doubles its context.
function handler(fn: object) {
  if (!("_handler" in fn) || typeof fn._handler !== "function") throw new Error("Missing Convex handler")
  return fn._handler
}

const pool = "jive-compute-test"
const connection = "synthetic"
const checkCaller = { holder: "organization:compute-check", workflow: null, resource: null }
const workflowCaller = { holder: "workflow:computeCheck", workflow: "computeCheck", resource: "machines" }

test("a stale turn cannot reserve the pool, regardless of caller or attachment", async () => {
  expect(recordStart.isInternal).toBe(true)
  for (const caller of [workflowCaller, checkCaller]) {
    const args = { ...caller, worker: pool + "/reserved", connection, startedAt: 1, deadline: 600001 }
    await expect(handler(recordStart)({}, args)).rejects.toThrow("LegacyComputeStartFenced")
  }
})

test("both legacy actions stop at the same reservation, before grants and create", async () => {
  const calls: string[] = []
  const ctx = {
    runQuery(ref: ReturnType<typeof makeFunctionReference>) {
      calls.push(getFunctionName(ref))
      if (getFunctionName(ref) === "computeLauncher:computeConnections") return [{ connection }]
      if (getFunctionName(ref) === "computeLauncher:liveFor") return []
      if (getFunctionName(ref) !== "computeLauncher:plans") throw new Error("Unexpected query")
      return [{
        ...workflowCaller, pool, connection, status: "ready", live: [], bound: [],
        steps: computeCheck.graph.steps.map(step => step.id),
        counts: {
          lines: computeCheck.graph.lines.map(line => ({ line: line.id, tasks: 1 })),
          steps: [], budgets: { cpu: { limit: 1 }, agents: { limit: 0 } },
        },
        machines: { most: 1, install: ["@jive-sh/workflow-platform@2.1.0"], module: "fixture", cpus: 1, memoryGib: 1,
          timeoutSeconds: 600, network: { kind: "internet" } },
      }]
    },
    runMutation(ref: ReturnType<typeof makeFunctionReference>, args: unknown) {
      calls.push(getFunctionName(ref))
      return handler(recordStart)({}, args)
    },
  }
  await expect(handler(check)(ctx, { pool, connection })).rejects.toThrow("LegacyComputeStartFenced")
  expect(calls).toEqual(["computeLauncher:computeConnections", "computeLauncher:recordStart"])
  calls.length = 0
  const previous = new Map(["CONVEX_SITE_URL", "CONVEX_CLOUD_URL", "WORKER_SIGNING_KEY"].map(key => [key, process.env[key]] as const))
  try {
    process.env["CONVEX_SITE_URL"] = "https://fixture.convex.site"
    process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud"
    process.env["WORKER_SIGNING_KEY"] = await newWorkerSigningKey()
    await expect(handler(launch)(ctx, {})).rejects.toThrow("LegacyComputeStartFenced")
    expect(calls).toEqual(["computeLauncher:plans", "computeLauncher:liveFor", "computeLauncher:recordStart"])
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("other pools still reserve and already acquired workers can finish", async () => {
  const rows: Record<string, unknown>[] = []
  const db = {
    insert(table: string, row: Record<string, unknown>) {
      expect(table).toBe("computeLaunches")
      rows.push(row)
    },
    query: () => ({ withIndex: () => ({ unique: () => rows[0] }) }),
    patch: (_id: string, patch: object) => Object.assign(rows[0]!, patch),
  }
  const args = { ...workflowCaller, worker: pool + "-other/control", connection, startedAt: 1, deadline: 600001 }
  await handler(recordStart)({ db }, args)
  expect(rows).toEqual([{ ...args, state: "starting" }])
  const worker = pool + "/already-reserved"
  rows[0] = { ...args, worker, state: "starting", _id: "existing" }
  await handler(recordRunning)({ db }, { worker })
  expect(rows[0]).toMatchObject({ state: "running", deadline: args.deadline })
  await handler(recordEnd)({ db }, { worker, result: "succeeded", exitCode: 0 })
  expect(rows[0]).toMatchObject({ state: "ended", exitCode: 0, deadline: args.deadline, connection })
})
