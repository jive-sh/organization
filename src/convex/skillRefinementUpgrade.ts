import { lineIdOf, type WorkflowGraph, type WorkflowPackage } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { FunctionReturnType } from "convex/server"
import { Option, Schema } from "effect"
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"

const name = "jive-agentic-workflow-skill-refinement"
const repository = "https://github.com/jive-sh/" + name
type Pending = NonNullable<FunctionReturnType<ComponentApi["places"]["pendingForUpgrade"]>>[number]
const fieldsOf = Schema.decodeUnknownOption(skillRefinement.task.fields, { onExcessProperty: "error" })
const digest = /^[0-9a-f]{64}$/

// The deployed 0.8 graph writes the same round-one progress entries up to Judge.
// Judge → Install stays with its original worker. File references alone cannot verify the saved write checkpoint.
const routes = [
  ["classify", "classified", "draft"],
  ["draft", "drafted", "choose"],
  ["draft", "draftAgain", "draft"],
  ["choose", "chosen", "retire"],
  ["retire", "retired", "ab"],
  ["ab", "written", "judge"],
] as const

export function canReadPending(current: { package?: WorkflowPackage; version: string }, target: WorkflowPackage) {
  return current.package?.name === name && current.package.repository === repository &&
    current.package.version === "0.8.0" && current.version === "eb7880a6" &&
    target.name === name && target.repository === repository && target.version === "0.9.1"
}

/** Check file references in Convex. The worker still verifies the saved bytes against progressSha before replay. */
export function compatibleInput(row: Pending, target: WorkflowGraph): boolean {
  if (row.startedBy !== "task" && row.startedBy !== "request") return false
  const route = routes.find(([step, endState, next]) =>
    lineIdOf({ from: { step, endState }, to: { step: next } }) === row.line)
  if (!route) return false
  const [step, endState, next] = route
  if (!target.lines.some(line => line.id === row.line && "step" in line.from && line.from.step === step &&
    line.from.endState === endState && "step" in line.to && line.to.step === next)) return false
  const decoded = fieldsOf(row.fields)
  if (Option.isNone(decoded)) return false
  const fields = decoded.value
  if (!fields.item || !fields.machine || !fields.inputs || !fields.classified || fields.round !== 1 ||
      !fields.progressSha || !digest.test(fields.progressSha) || fields.ranked || fields.installed) return false
  const files = new Set(row.files.filter(file => file.ref).map(file => file.name))
  if (files.size !== row.files.length || !files.has("item.md") || !files.has("progress.json")) return false
  if (fields.earlierTries && !files.has("earlier-tries.md")) return false
  if (step === "classify") return fields.draft === null && fields.chosenCases === null
  if (fields.draft?.file !== "draft.json" || !digest.test(fields.draft.sha) || !files.has("draft.json")) return false
  if (step === "draft") return fields.chosenCases === null
  if (!fields.chosenCases) return false
  return next !== "judge" || files.has("replies.json")
}
