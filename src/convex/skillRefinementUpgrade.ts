import { lineIdOf, type WorkflowGraph, type WorkflowPackage } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import type { FunctionReturnType } from "convex/server";
import { Array, Option, Schema } from "effect";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";

const name = "jive-agentic-workflow-skill-refinement";
const repository = "https://github.com/jive-sh/" + name;
/** One waiting task, as the platform lists it for an upgrade. */
export type Pending = NonNullable<FunctionReturnType<ComponentApi["places"]["pendingForUpgrade"]>>[number];
const fieldsOf = Schema.decodeUnknownOption(skillRefinement.task.fields, { onExcessProperty: "error" });
const digest = /^[0-9a-f]{64}$/;

// The deployed 0.8 graph writes the same round-one progress entries up to Judge.
// Judge → Install stays with its original worker. File references alone cannot verify the saved write checkpoint.
const routes = [
  ["classify", "classified", "draft"],
  ["draft", "drafted", "choose"],
  ["draft", "draftAgain", "draft"],
  ["choose", "chosen", "retire"],
  ["retire", "retired", "ab"],
  ["ab", "written", "judge"],
] as const;

const isRelease = (one: WorkflowPackage, version: string) =>
  one.name === name && Option.contains(Option.fromUndefinedOr(one.repository), repository) && one.version === version;

const COMPATIBLE_REGISTERED: ReadonlyArray<readonly [string, string]> = [
  ["0.8.0", "eb7880a6"],
  ["0.9.1", "6a966b81"],
  ["0.9.2", "6a966b81"],
];

export function canReadPending(
  current: Pick<NonNullable<FunctionReturnType<ComponentApi["workflows"]["get"]>>, "package" | "version">,
  target: WorkflowPackage,
) {
  return (
    Option.exists(Option.fromUndefinedOr(current.package), (registered) =>
      COMPATIBLE_REGISTERED.some(([version, graphVersion]) => isRelease(registered, version) && current.version === graphVersion),
    ) && isRelease(target, "0.10.0")
  );
}

/** Check file references in Convex. The worker still verifies the saved bytes against progressSha before replay. */
export function compatibleInput(row: Pending, target: WorkflowGraph): boolean {
  if (row.startedBy !== "task" && row.startedBy !== "request") return false;
  const maybeRoute = Array.findFirst(routes, ([step, endState, next]) => lineIdOf({ from: { step, endState }, to: { step: next } }) === row.line);
  if (Option.isNone(maybeRoute)) return false;
  const [step, endState, next] = maybeRoute.value;
  if (
    !target.lines.some(
      (line) =>
        line.id === row.line && "step" in line.from && line.from.step === step && line.from.endState === endState && "step" in line.to && line.to.step === next,
    )
  )
    return false;
  const maybeFields = fieldsOf(row.fields);
  if (Option.isNone(maybeFields)) return false;
  const fields = maybeFields.value;
  // The package's own schema: a field no step has set yet is null, or left out.
  const maybeInputs = Option.fromNullOr(fields.inputs);
  const maybeProgress = Option.fromUndefinedOr(fields.progressSha);
  const maybeDraft = Option.fromNullOr(fields.draft);
  const isClassified = Option.isSome(Option.fromNullOr(fields.classified));
  const hasChosen = Option.isSome(Option.fromNullOr(fields.chosenCases));
  const isPastJudge = Option.isSome(Option.fromNullOr(fields.ranked)) || Option.isSome(Option.fromNullOr(fields.installed));
  if (
    fields.item === "" ||
    fields.machine === "" ||
    !Option.exists(maybeInputs, (inputs) => inputs !== "") ||
    !isClassified ||
    fields.round !== 1 ||
    !Option.exists(maybeProgress, (sha) => digest.test(sha)) ||
    isPastJudge
  )
    return false;
  const files = new Set(row.files.filter((file) => file.ref !== "").map((file) => file.name));
  if (files.size !== row.files.length || !files.has("item.md") || !files.has("progress.json")) return false;
  if (fields.earlierTries && !files.has("earlier-tries.md")) return false;
  if (step === "classify") return Option.isNone(maybeDraft) && !hasChosen;
  if (!Option.exists(maybeDraft, (draft) => draft.file === "draft.json" && digest.test(draft.sha)) || !files.has("draft.json")) return false;
  if (step === "draft") return !hasChosen;
  if (!hasChosen) return false;
  return next !== "judge" || files.has("replies.json");
}
