import { defineTable } from "convex/server";
import { v } from "convex/values";

export const npmTrustTarget = v.object({
  packageName: v.string(),
  repositoryId: v.string(),
  repository: v.object({ owner: v.string(), name: v.string() }),
  environment: v.string(),
});

/** Deploy-only targets can describe private repositories without placing those names in the public project. */
export const npmTrustPrivateTargets = defineTable(npmTrustTarget.fields).index("by_package", ["packageName"]);
