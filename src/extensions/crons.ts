import { cronJobs } from "convex/server";
import { internalReference } from "./references";

const crons = cronJobs();

// Emit per-deployment Convex usage totals, deltas, and hourly burn rates to Maple every 5 minutes (fail-open).
crons.interval("emit convex deployment usage metrics to maple", { minutes: 5 }, internalReference<"action">("convexTelemetry:collectAndEmit"), {});

// Run an ephemeral self-hosted Renovate dependency sweep on DigitalOcean every 2 hours (fail-open, zero stored GitHub secrets).
crons.interval("run self-hosted renovate dependency sweep", { hours: 2 }, internalReference<"action">("renovate:runSweep"), {});

export default crons;
