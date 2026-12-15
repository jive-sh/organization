import { computeLauncherTables } from "@jive-sh/workflow-platform"
import { defineSchema, defineTable } from "convex/server"
import { v } from "convex/values"
import { commentTables, dependencyTables, pipelineArchiveTables, pipelinePublicationTables, proposalTables, repositoryAccountTables, resourceTables, spendingLimitTables, workerTables, workflowAdmissionTables } from "jive-abstract-organization/app/index.js"
import { npmTrustPrivateTargets } from "./npmTrustSchema"

// A zero-count replay must not erase how much changed in the original transaction.
const computeMigrations = defineTable({ grants: v.number(), resources: v.number() })

// A retained task file is the result. This receipt also records ownership across uncertain CI replies.
const computeProofs = defineTable({
  fixture: v.string(), filesystem: v.string(), shareId: v.string(), account: v.string(), connection: v.string(), job: v.string(),
  task: v.optional(v.string()), worker: v.optional(v.string()), report: v.optional(v.string()),
  verified: v.optional(v.boolean()), disabledAt: v.optional(v.number()), cleanedAt: v.optional(v.number()),
})

/** Connections, workflow resources, worker records, compute machines, proposals, comments, and workflow controls. */
export default defineSchema({ ...repositoryAccountTables, ...resourceTables, ...dependencyTables, ...pipelineArchiveTables, ...pipelinePublicationTables, npmTrustPrivateTargets, ...workerTables, ...computeLauncherTables, computeMigrations, computeProofs, ...proposalTables, ...commentTables, ...spendingLimitTables, ...workflowAdmissionTables })
