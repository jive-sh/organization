import { cronJobs } from "convex/server";
import { internalReference } from "./references";

const crons = cronJobs();

// Run an ephemeral self-hosted Renovate dependency sweep on DigitalOcean every 2 hours (fail-open, zero stored GitHub secrets).
crons.interval("run self-hosted renovate dependency sweep", { hours: 2 }, internalReference<"action">("renovate:runSweep"), {});

export default crons;
