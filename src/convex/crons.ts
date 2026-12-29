import { cronJobs } from "convex/server";
import { internalReference } from "./references";

const crons = cronJobs();

// Emit per-deployment Convex usage totals, deltas, and hourly burn rates to Maple every 5 minutes (fail-open).
crons.interval("emit convex deployment usage metrics to maple", { minutes: 5 }, internalReference<"action">("convexTelemetry:collectAndEmit"), {});

export default crons;
