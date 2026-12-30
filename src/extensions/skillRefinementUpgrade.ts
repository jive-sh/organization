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

/** One kind of task 0.9.1 and 0.9.2 leave waiting beyond a first round's straight way, and all it must hold to be taken over. */
interface Kind {
  readonly step: string;
  readonly endState: string;
  readonly next: string;
  readonly round: 1 | 2;
  /** Whether Classify has run. */
  readonly isClassified: boolean;
  /** The file of the round's own draft; none before Draft. */
  readonly maybeDraft: Option.Option<string>;
  readonly hasChosen: boolean;
  /** Whether Judge ranked the first round and found no winner; its ranking then stays on the task. */
  readonly wasJudged: boolean;
  /** What the steps still to come read, beside `item.md` and `progress.json`. */
  readonly files: ReadonlyArray<string>;
}
const AFTER_JUDGE = { isClassified: true, hasChosen: true, wasJudged: true };
const FIRST_ROUND = ["draft.json", "replies.json", "judged.json"];
/**
 * The real 0.11.0 worker finished a task of each kind from what the real 0.9.1 worker had stored, and stored, asked and
 * installed what 0.9.1 did. A kind that isn't here is refused, such as Judge → Install.
 */
const KINDS: ReadonlyArray<Kind> = [
  // Only the judge is calibrated so far.
  {
    step: "calibrate",
    endState: "usable",
    next: "classify",
    round: 1,
    isClassified: false,
    maybeDraft: Option.none(),
    hasChosen: false,
    wasJudged: false,
    files: [],
  },
  // The first round had no winner, and the second draft isn't written yet.
  { ...AFTER_JUDGE, step: "judge", endState: "draftAgain", next: "draft", round: 1, maybeDraft: Option.some("draft.json"), files: FIRST_ROUND },
  // The second draft changes no section the first round's cases didn't cover.
  {
    ...AFTER_JUDGE,
    step: "draft",
    endState: "covered",
    next: "ab",
    round: 2,
    maybeDraft: Option.some("draft-2.json"),
    files: [...FIRST_ROUND, "draft-2.json"],
  },
  // The second draft changes another section, whose cases were chosen and checked.
  {
    ...AFTER_JUDGE,
    step: "retire",
    endState: "retired",
    next: "ab",
    round: 2,
    maybeDraft: Option.some("draft-2.json"),
    files: [...FIRST_ROUND, "draft-2.json"],
  },
  // The second round's replies are written, after a first round that was judged.
  {
    ...AFTER_JUDGE,
    step: "ab",
    endState: "written",
    next: "judge",
    round: 2,
    maybeDraft: Option.some("draft-2.json"),
    files: [...FIRST_ROUND, "draft-2.json", "replies-2.json"],
  },
  // The same after a first draft that didn't apply: that round ended at Draft, so it has no replies and no ranking.
  {
    step: "ab",
    endState: "written",
    next: "judge",
    round: 2,
    isClassified: true,
    maybeDraft: Option.some("draft-2.json"),
    hasChosen: true,
    wasJudged: false,
    files: ["draft.json", "draft-2.json", "replies-2.json"],
  },
];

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
    ) && isRelease(target, "0.11.0")
  );
}

/** Whether the registered version is one whose tasks of `KINDS` were tried. */
export const leavesKnownKinds = (current: Pick<NonNullable<FunctionReturnType<ComponentApi["workflows"]["get"]>>, "package">) =>
  Option.exists(Option.fromUndefinedOr(current.package), (registered) => isRelease(registered, "0.9.1") || isRelease(registered, "0.9.2"));

const isLineOf = (line: WorkflowGraph["lines"][number], { step, endState, next }: Pick<Kind, "step" | "endState" | "next">) =>
  "step" in line.from && line.from.step === step && line.from.endState === endState && "step" in line.to && line.to.step === next;

/** Whether the task is of one of `KINDS` and holds all that kind must. The worker still verifies the saved bytes, as below. */
export function isKnownKind(row: Pending, target: WorkflowGraph): boolean {
  if (row.startedBy !== "task" && row.startedBy !== "request") return false;
  const maybeFields = fieldsOf(row.fields);
  if (Option.isNone(maybeFields)) return false;
  const { item, machine, inputs, progressSha, round, classified, draft, chosenCases, ranked, installed, earlierTries } = maybeFields.value;
  const hasBegun =
    item !== "" &&
    machine !== "" &&
    Option.exists(inputs, (one) => one !== "") &&
    Option.exists(progressSha, (sha) => digest.test(sha)) &&
    Option.isNone(installed);
  const files = new Set(row.files.filter(({ ref }) => ref !== "").map((file) => file.name));
  if (!hasBegun || files.size !== row.files.length) return false;
  return KINDS.some((kind) => {
    const needed = ["item.md", "progress.json", ...(earlierTries ? ["earlier-tries.md"] : []), ...kind.files];
    const hasItsDraft = Option.match(kind.maybeDraft, {
      onNone: () => Option.isNone(draft),
      onSome: (file) => Option.exists(draft, (one) => one.file === file && digest.test(one.sha)),
    });
    const hasItsRanking = kind.wasJudged
      ? Option.exists(ranked, (one) => one.file === "judged.json" && digest.test(one.sha) && Option.isNone(one.winner))
      : Option.isNone(ranked);
    return (
      row.line === lineIdOf({ from: { step: kind.step, endState: kind.endState }, to: { step: kind.next } }) &&
      target.lines.some((line) => line.id === row.line && isLineOf(line, kind)) &&
      round === kind.round &&
      Option.isSome(classified) === kind.isClassified &&
      hasItsDraft &&
      Option.isSome(chosenCases) === kind.hasChosen &&
      hasItsRanking &&
      needed.every((file) => files.has(file))
    );
  });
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
  // The package's own schema: a field no step has set yet is none.
  const { inputs: maybeInputs, progressSha: maybeProgress, draft: maybeDraft } = fields;
  const isClassified = Option.isSome(fields.classified);
  const hasChosen = Option.isSome(fields.chosenCases);
  const isPastJudge = Option.isSome(fields.ranked) || Option.isSome(fields.installed);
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
