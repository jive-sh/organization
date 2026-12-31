import { defineTable } from "convex/server";
import { v } from "convex/values";
import { npmTrustPrivateTargets } from "./npmTrustSchema";

// A zero-count replay must not erase how much changed in the original transaction.
const computeMigrations = defineTable({ grants: v.number(), resources: v.number() });

/** Latest emitted Convex deployment usage snapshot per deployment, for O(1) per-interval delta calculation. */
const convexUsageSnapshots = defineTable({
  deployment: v.string(),
  project: v.string(),
  organization: v.string(),
  environment: v.string(),
  month: v.number(),
  sampledAt: v.number(),
  seedStatus: v.string(),
  metrics: v.record(v.string(), v.number()),
}).index("by_deployment", ["deployment"]);

/** Synced Maple observability dashboard records keyed by logical dashboard key. */
const observabilityDashboards = defineTable({
  key: v.string(),
  namespace: v.string(),
  dashboardId: v.string(),
  immutableId: v.string(),
  version: v.number(),
  url: v.union(v.string(), v.null()),
  specHash: v.optional(v.string()),
  syncedAt: v.number(),
}).index("by_key", ["key"]);

/** Synced Maple observability monitor records keyed by logical monitor key. */
const observabilityMonitors = defineTable({
  key: v.string(),
  namespace: v.string(),
  monitorId: v.string(),
  immutableId: v.string(),
  url: v.union(v.string(), v.null()),
  specHash: v.string(),
  syncedAt: v.number(),
}).index("by_key", ["key"]);

export const filesystemCreation = v.object({
  status: v.literal("created"),
  shareId: v.string(),
  region: v.string(),
});

export const readyProofShare = v.object({
  status: v.literal("found"),
  shareId: v.string(),
  region: v.string(),
  vpcIds: v.array(v.string()),
  ready: v.literal(true),
});

const proofPlacement = v.object({
  run: v.string(),
  worker: v.string(),
  shareId: v.string(),
  region: v.string(),
  assignmentIdentity: v.optional(v.string()),
  vpcId: v.string(),
  dropletId: v.number(),
  verifiedAt: v.number(),
});

const legacyFilesystemCreation = v.object({
  status: v.literal("ready"),
  resource: v.object({
    id: v.string(),
    pool: v.string(),
    name: v.string(),
    region: v.string(),
    sizeGib: v.literal(50),
    state: v.union(v.literal("creating"), v.literal("ready")),
  }),
});

// A retained task file is the result. This receipt also records ownership across uncertain CI replies.
const computeProofs = defineTable({
  fixture: v.string(),
  filesystem: v.string(),
  providerName: v.string(),
  account: v.string(),
  connection: v.string(),
  job: v.string(),
  region: v.string(),
  placementWorker: v.optional(v.string()),
  ownership: v.union(v.literal("reserved"), v.literal("planned"), v.literal("ambiguous"), v.literal("owned")),
  creation: v.optional(v.union(filesystemCreation, legacyFilesystemCreation)),
  reservedShareId: v.optional(v.string()),
  share: v.optional(readyProofShare),
  seedPlacement: v.optional(proofPlacement),
  placement: v.optional(proofPlacement),
  cleanupPlacement: v.optional(proofPlacement),
  allocationAttempted: v.optional(v.boolean()),
  absentAt: v.optional(v.number()),
  armedAt: v.optional(v.number()),
  createdAt: v.optional(v.number()),
  workerRemovedAt: v.optional(v.number()),
  removalRequestedAt: v.optional(v.number()),
  deletedAt: v.optional(v.number()),
  fixtureCleanedAt: v.optional(v.number()),
  task: v.optional(v.string()),
  worker: v.optional(v.string()),
  report: v.optional(v.string()),
  verified: v.optional(v.boolean()),
  disabledAt: v.optional(v.number()),
  cleanedAt: v.optional(v.number()),
}).index("by_allocation", ["allocationAttempted"]);

/**
 * Each lease of the always check (computeAlwaysCheck.ts): when the deploy job raised the workflow's CPU budget, the
 * scheduled call that sets it back to 0 at `expiresAt`, and when and how the lease ended. At most one is `active`.
 */
const computeAlwaysLeases = defineTable({
  active: v.boolean(),
  requestedBy: v.string(),
  startedAt: v.number(),
  expiresAt: v.number(),
  expiry: v.optional(v.id("_scheduled_functions")),
  endedAt: v.optional(v.number()),
  endedAs: v.optional(v.union(v.literal("checked"), v.literal("failed"), v.literal("expired"))),
}).index("by_active", ["active"]);

/** Organization-specific Convex tables merged into the generated schema by `jive-organization cicd build`. */
export const extraTables = {
  npmTrustPrivateTargets,
  computeMigrations,
  computeProofs,
  computeAlwaysLeases,
  convexUsageSnapshots,
  observabilityDashboards,
  observabilityMonitors,
};
