import { cronJobs, makeFunctionReference } from "convex/server"

/** Keep one schedule for the platform, including across upgrades. */
const crons = cronJobs()
crons.interval("compute launcher", { minutes: 1 }, makeFunctionReference<"action">("computeLauncher:launch") as any, {})
export default crons
